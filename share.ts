import { ModuleGraph } from "../modules/index";
import { BindingResult, bindingChild } from "../binder/index";
import { CheckResult, bytesType, canonicalSymbol, fixedArrayElement, fixedArraySize, functionClose, functionParams, functionReturn, genericArguments, genericBase, joinTypes, literalType, primitiveType, replaceType, replaceTypesSimultaneous, resourceSubstitution, semanticElement, semanticTuple, splitTypes } from "../checker/index";
import { AstNode, AttributeKind, EdgeRole, NodeKind } from "../parser/index";

// --ref-objects (#534). El checker trabaja con los tipos tal como se escriben; aquí, antes de
// generar el IR, un `Dog` de un módulo con el modo pasa a ser rc<Dog>, `Dog[]` pasa a ser
// rc<rc<Dog>[]>, etc. Del IR en adelante no hay dos semánticas: solo rc<T>, que ya existía.
//
// Dos vistas de un tipo:
//   compartida (on)  la de un módulo con el modo: todo objeto, array, tupla, Map y Set es un rc.
//   por valor        la de los demás. Una clase declarada en un módulo con el modo es un rc
//                    también aquí: su código cuenta con ello.
// Un valor que cruza de una a otra se convierte: en la tabla `conversions` queda el tipo compartido.
const memoryNames: string[] = ["ptr","constPtr","ref","constRef","readonly","rc","constRc"];
function mode(text: string): string { const base: string = genericBase(text); return memoryNames.includes(base) ? base : ""; }
function inner(text: string): string { return mode(text) == "" ? text : genericArguments(text)[0]; }
export function sharedMode(text: string): boolean { return mode(text) == "rc" || mode(text) == "constRc"; }
// El objeto, sin su rc.
export function sharedBody(text: string): string { return sharedMode(text) ? inner(text) : text; }
function aggregate(element: string): string { return functionClose(element) >= 0 || splitTypes(element,"|").length > 1 || splitTypes(element,"&").length > 1 ? "(" + element + ")" : element; }

function body0(text: string): string { let body: string = text; while (mode(body) != "") body = inner(body); return body; }

export class ObjectSharing {
  graph: ModuleGraph; binding: BindingResult; checked: CheckResult;
  // Los tipos del checker, y los mismos en las dos vistas.
  types: string[][]; symbols: string[]; known: Map<string,string>; plain: Map<string,string>;
  constructor(graph: ModuleGraph, binding: BindingResult, checked: CheckResult) { this.graph = graph; this.binding = binding; this.checked = checked; this.types = []; this.symbols = []; this.known = new Map<string,string>(); this.plain = new Map<string,string>(); }
  on(module: number): boolean { return module >= 0 && module < this.graph.modules.length && this.graph.modules[module].refObjects; }
  kindOf(module: number, id: number): NodeKind { return this.graph.modules[module].cached.result.ast.nodes[id].kind; }
  attributeOf(module: number, id: number, name: AttributeKind): string { return this.graph.modules[module].cached.result.ast.nodes[id].get(name); }
  childOf(module: number, id: number, role: EdgeRole): number { for (const edge of this.graph.modules[module].cached.result.ast.nodes[id].edges) if (edge.role == role) return edge.node; return -1; }
  view(text: string, on: boolean): string {
    if (text == "" || text.startsWith("!") || text.startsWith("class:") || primitiveType(text)) return text;
    if ((text.startsWith("@") || text.startsWith("$")) && text.indexOf("[]",0) < 0 && text.indexOf("#",0) < 0 && text.indexOf("<",0) < 0 && text.indexOf("|",0) < 0) return text;
    const found: Optional<string> = on ? this.known.get(text) : this.plain.get(text); if (found.isPresent()) return found.value();
    const result: string = this.build(text,on); if (on) this.known.set(text,result); else this.plain.set(text,result); return result;
  }
  views(texts: string[], on: boolean): string[] { let result: string[] = []; for (const text of texts) result.push(this.view(text.trim(),on)); return result; }
  build(text: string, on: boolean): string {
    const held: string = mode(text);
    if (held == "readonly") { const value: string = this.view(inner(text),on); return on || sharedMode(value) ? value : "readonly<" + value + ">"; }
    if (held == "rc" || held == "constRc") return held + "<" + sharedBody(this.view(inner(text),on)) + ">";
    if (held == "ptr" || held == "constPtr") return held + "<" + sharedBody(this.view(inner(text),on)) + ">";
    if (held != "") return held + "<" + this.view(inner(text),on) + ">";
    if (functionClose(text) >= 0) { let parameters: string[] = []; for (const parameter of functionParams(text)) parameters.push(parameter.startsWith("...") ? "..." + this.view(parameter.slice(3,parameter.length),on) : this.view(parameter,on)); return "(" + parameters.join(",") + ")=>" + this.view(functionReturn(text),on); }
    if (splitTypes(text,"|").length > 1) { let literals: boolean = true; for (const part of splitTypes(text,"|")) if (!literalType(part)) literals = false; if (literals) return text; return joinTypes(this.views(splitTypes(text,"|"),on),"|"); }
    if (splitTypes(text,"&").length > 1) { let parts: string[] = []; let any: boolean = on; for (const part of this.views(splitTypes(text,"&"),on)) { if (sharedMode(part)) any = true; parts.push(sharedBody(part)); } return any ? "rc<" + parts.join("&") + ">" : parts.join("&"); }
    if (literalType(text)) return text;
    if (text.endsWith("[]")) return this.wrap(aggregate(this.view(semanticElement(text),on)) + "[]",on);
    if (fixedArraySize(text) >= 0) return this.wrap(aggregate(this.view(fixedArrayElement(text),on)) + "[" + numberToString(fixedArraySize(text)) + "]",on);
    if (semanticTuple(text)) {
      let parts: string[] = []; for (const part of splitTypes(text.slice(1,text.length-1),",")) parts.push(part.startsWith("...") ? "..." + sharedBody(this.view(part.slice(3,part.length),on)) : this.view(part,on));
      return this.wrap("[" + parts.join(",") + "]",on);
    }
    const base: string = genericBase(text); const nominal: number = canonicalSymbol(text);
    if (nominal >= 0 && nominal < this.binding.symbols.length) {
      const s = this.binding.symbols[nominal]; const own: string = base == "" ? text : base + "<" + this.views(genericArguments(text),on).join(",") + ">";
      return ["ClassDeclaration","InterfaceDeclaration"].includes(s.kind) ? this.wrap(own,on || this.on(s.module)) : own;
    }
    if (base == "weak") return "weak<" + sharedBody(this.view(genericArguments(text)[0],on)) + ">";
    if (base == "WeakMap" || base == "WeakSet") { let parts: string[] = this.views(genericArguments(text),on); if (!on) parts[0] = sharedBody(parts[0]); return this.wrap(base + "<" + parts.join(",") + ">",on); }
    if (base == "variant") { const parts: string[] = genericArguments(text); return "variant<" + this.view(parts[0],on) + "," + parts[1] + ">"; }
    if (base != "") return this.wrap(base + "<" + this.views(genericArguments(text),on).join(",") + ">",on && ["Map","Set"].includes(base));
    return this.wrap(text,on && bytesType(text) && text != "DataView");
  }
  wrap(text: string, shared: boolean): string { return shared ? "rc<" + text + ">" : text; }

  // Un tipo que se ha estrechado (`t`, sacado de `from`) en la vista de ese `from`.
  relate(from: string, to: string, t: string, on: boolean): string {
    if (t == from) return to;
    if (genericBase(from) == "Optional" && genericBase(to) == "Optional") return genericBase(t) == "Optional" ? "Optional<" + this.relate(genericArguments(from)[0],genericArguments(to)[0],genericArguments(t)[0],on) + ">" : this.relate(genericArguments(from)[0],genericArguments(to)[0],t,on);
    if (genericBase(t) == "Optional") return "Optional<" + this.relate(from,to,genericArguments(t)[0],on) + ">";
    const a: string[] = splitTypes(from,"|"); const b: string[] = splitTypes(to,"|"); const wanted: string[] = splitTypes(t,"|");
    if (a.length > 1 && a.length == b.length) {
      let parts: string[] = []; for (const part of wanted) { let found: string = ""; for (let at: number = 0; at < a.length; at = at+1) if (a[at] == part) found = b[at]; parts.push(found == "" ? this.view(part,on) : found); }
      return joinTypes(parts,"|");
    }
    return this.view(t,on || sharedMode(to));
  }
  // La firma con la que se llama: la de la declaración, en la vista de su módulo, con sus
  // parámetros de tipo sustituidos en la de quien llama.
  signature(pattern: string, actual: string, owner: boolean, on: boolean): string {
    if (owner == on) return this.view(actual,on);
    let result: string = this.view(pattern,owner); if (pattern.indexOf("@",0) < 0) return this.view(actual,owner);
    let at: number = 0;
    while (at < pattern.length) {
      if (pattern.charCodeAt(at) != 64) { at = at+1; continue; }
      let end: number = at+1; while (end < pattern.length && pattern.charCodeAt(end) >= 48 && pattern.charCodeAt(end) <= 57) end = end+1;
      const token: string = pattern.slice(at,end); at = end; if (result.indexOf(token,0) < 0) continue;
      const value: string = resourceSubstitution(pattern,actual,token); if (value == "" || value == "!conflicting-inference") return this.view(actual,owner);
      if (value != token) result = replaceType(result,token,this.view(value,on));
    }
    return result;
  }
  // El tipo de un campo o de un método, con los argumentos de la clase de quien lo recibe.
  memberPattern(receiver: string, member: number, on: boolean): string {
    const s = this.binding.symbols[member]; const value: string = this.view(this.symbols[member],this.on(s.module)); let body: string = receiver; while (mode(body) != "" || genericBase(body) == "Optional") body = genericArguments(body)[0];
    const scope: number = s.scope; if (scope < 0) return value; const owner: number = this.binding.scopes[scope].node; const actuals: string[] = genericArguments(body); let from: string[] = []; let to: string[] = []; let at: number = 0;
    for (const edge of this.graph.modules[s.module].cached.result.ast.nodes[owner].edges) if (edge.role == EdgeRole.TypeParameters && at < actuals.length) { from.push("@"+numberToString(this.binding.files[s.module].declarations[edge.node])); to.push(this.view(actuals[at],on)); at = at+1; }
    return replaceTypesSimultaneous(value, from, to);
  }
  originalMember(receiver: string, member: number): string {
    const s = this.binding.symbols[member]; const value: string = this.symbols[member]; let body: string = receiver; while (mode(body) != "" || genericBase(body) == "Optional") body = genericArguments(body)[0];
    if (s.scope < 0) return value; const owner: number = this.binding.scopes[s.scope].node; const actuals: string[] = genericArguments(body); let from: string[] = [];
    for (const edge of this.graph.modules[s.module].cached.result.ast.nodes[owner].edges) if (edge.role == EdgeRole.TypeParameters) from.push("@"+numberToString(this.binding.files[s.module].declarations[edge.node]));
    return replaceTypesSimultaneous(value, from, actuals);
  }
  run(): void {
    for (const file of this.checked.files) this.types.push(file.types); this.symbols = this.checked.symbolTypes;
    for (let sid: number = 0; sid < this.symbols.length; sid = sid+1) this.checked.symbolTypes[sid] = this.view(this.symbols[sid],this.on(this.binding.symbols[sid].module));
    for (let m: number = 0; m < this.graph.modules.length; m = m+1) for (let id: number = 0; id < this.types[m].length; id = id+1) this.node(m,id);
    // El valor de un await sale de su operando: convertir la promesa entera sería otra corutina.
    for (let m: number = 0; m < this.graph.modules.length; m = m+1) for (let id: number = 0; id < this.types[m].length; id = id+1) if (this.kindOf(m,id) == NodeKind.AwaitExpression) this.awaited(m,id);
  }
  awaited(m: number, id: number): void {
    const operand: number = this.childOf(m,id,EdgeRole.Operand); const got: string = this.checked.files[m].types[operand]; const conversion: string = this.checked.files[m].conversions[operand]; const settled: boolean = this.checked.files[m].settled.has(operand);
    if (genericBase(got) != "Promise" || genericBase(conversion) != "Promise" || got == conversion || settled || ![NodeKind.CallExpression,NodeKind.MemberCallExpression].includes(this.kindOf(m,operand))) return;
    const whole: string = this.checked.files[m].conversions[id] != "" ? this.checked.files[m].conversions[id] : this.checked.files[m].types[id];
    this.checked.files[m].conversions[operand] = ""; this.checked.files[m].types[id] = genericArguments(got)[0]; this.checked.files[m].conversions[id] = whole;
  }
  // Un valor de tipo `own` que quien lo usa espera compartido (o convertido como dijo el checker).
  convertTo(m: number, id: number, own: string): void {
    const t: string = this.types[m][id]; const asked: string = this.checked.files[m].conversions[id]; const wanted: string = this.view(asked != "" ? asked : t,this.on(m));
    this.checked.files[m].types[id] = own; this.checked.files[m].conversions[id] = asked != "" || wanted != own ? wanted : "";
  }
  // Un place de otra vista se usa tal cual (`o.lista.push(x)`): su tipo es el del sitio.
  plainPlace(m: number, id: number): string {
    const kind: NodeKind = this.kindOf(m,id); const t: string = this.types[m][id]; const on: boolean = this.on(m);
    if (kind == NodeKind.IdentifierExpression) { const sid: number = this.binding.files[m].valueTargets[id]; if (sid < 0 || this.binding.symbols[sid].module < 0 || this.on(this.binding.symbols[sid].module) == on) return this.view(t,on); return this.relate(this.symbols[sid],this.view(this.symbols[sid],!on),t,!on); }
    if (kind == NodeKind.MemberExpression) {
      const sid: number = this.checked.files[m].members[id]; const object: number = this.childOf(m,id,EdgeRole.Object); if (sid < 0 || this.binding.symbols[sid].module < 0) return this.view(t,on);
      const s = this.binding.symbols[sid]; if (this.on(s.module) == on && this.sameView(m,object)) return this.view(t,on);
      if (!["ClassField","InterfaceField"].includes(s.kind)) return this.relate(this.symbols[sid],this.view(this.symbols[sid],this.on(s.module)),t,this.on(s.module));
      const receiver: string = this.types[m][object]; return this.relate(this.originalMember(receiver,sid),this.memberPattern(receiver,sid,this.sameView(m,object) ? on : !on),t,this.on(s.module));
    }
    if (kind == NodeKind.IndexExpression) { const object: number = this.childOf(m,id,EdgeRole.Object); return this.view(t,this.sameView(m,object) ? on : !on); }
    if (kind == NodeKind.UnaryExpression && this.attributeOf(m,id,AttributeKind.Operator) == "value!") return this.view(t,this.sameView(m,this.childOf(m,id,EdgeRole.Operand)) ? on : !on);
    return this.view(t,on);
  }
  // ¿Guarda ese sitio lo mismo que espera este módulo?
  sameView(m: number, id: number): boolean { return this.plainPlace(m,id) == this.view(this.types[m][id],this.on(m)); }
  node(m: number, id: number): void {
    const t: string = this.types[m][id]; const on: boolean = this.on(m); const kind: NodeKind = this.kindOf(m,id);
    if (this.checked.files[m].settled.has(id)) this.checked.files[m].settled.set(id,this.view(this.checked.files[m].settled.get(id) ?? "",on));
    if (t == "" && kind != NodeKind.CallExpression && kind != NodeKind.MemberCallExpression) return;
    if (kind == NodeKind.CallExpression || kind == NodeKind.MemberCallExpression) { this.call(m,id); return; }
    if (kind == NodeKind.NewExpression) { this.checked.files[m].signatures[id] = this.constructed(m,id); const made: string = this.view(t,on); this.convertTo(m,id,genericBase(t) == "Promise" || genericBase(t) == "weak" ? made : sharedBody(made)); return; }
    if (kind == NodeKind.ArrayLiteralExpression || kind == NodeKind.ObjectLiteralExpression) { this.convertTo(m,id,sharedBody(this.view(t,on))); return; }
    if ((kind == NodeKind.LiteralExpression && this.attributeOf(m,id,AttributeKind.Form) == "caught")) { this.convertTo(m,id,this.view(t,true)); return; }
    // Lo que se lanza es siempre un rc<Error>, venga del módulo que venga.
    if (kind == NodeKind.ThrowStatement || kind == NodeKind.TryStatement) { this.checked.files[m].types[id] = this.view(t,true); return; }
    if ([NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression,NodeKind.UnaryExpression].includes(kind)) {
      if (this.checked.files[m].receivers[id] != "") { const object: number = this.childOf(m,id,EdgeRole.Object); this.checked.files[m].receivers[id] = object >= 0 ? this.receiver(m,object,this.checked.files[m].receivers[id]) : this.view(this.checked.files[m].receivers[id],on); }
      const own: string = this.plainPlace(m,id); if (this.checked.files[m].signatures[id] != "") this.checked.files[m].signatures[id] = this.optionalSignature(m,id,own);
      this.convertTo(m,id,own); return;
    }
    if (this.checked.files[m].signatures[id] != "") this.checked.files[m].signatures[id] = this.view(this.checked.files[m].signatures[id],on);
    this.checked.files[m].types[id] = this.view(t,on); if (this.checked.files[m].conversions[id] != "") this.checked.files[m].conversions[id] = this.view(this.checked.files[m].conversions[id],on);
  }
  // o?.x deja en su firma el tipo de x.
  optionalSignature(m: number, id: number, own: string): string {
    const signature: string = this.checked.files[m].signatures[id]; const value: string = functionReturn(signature); const t: string = this.types[m][id];
    if (this.kindOf(m,id) != NodeKind.MemberExpression || functionClose(signature) < 0) return this.view(signature,this.on(m));
    return "()=>" + (value == t ? own : genericBase(own) == "Optional" ? genericArguments(own)[0] : own);
  }
  // El objeto que recibe la llamada, en la vista del sitio donde está.
  receiver(m: number, object: number, text: string): string {
    if ([NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression,NodeKind.UnaryExpression].includes(this.kindOf(m,object))) return this.view(text,this.sameView(m,object) ? this.on(m) : !this.on(m));
    return this.view(text,this.on(m));
  }
  constructed(m: number, id: number): string {
    const signature: string = this.checked.files[m].signatures[id]; const selected: number = this.checked.files[m].selected[id]; const owner: number = this.checked.files[m].selectedModules[id];
    if (selected < 0 || owner < 0) return this.view(signature,this.on(m)); return this.signature(this.types[owner][selected],signature,this.on(owner),this.on(m));
  }
  call(m: number, id: number): void {
    const t: string = this.types[m][id]; const on: boolean = this.on(m); const signature: string = this.checked.files[m].signatures[id]; const selected: number = this.checked.files[m].selected[id]; const owner: number = this.checked.files[m].selectedModules[id];
    const member: number = this.kindOf(m,id) == NodeKind.MemberCallExpression ? this.checked.files[m].members[id] : -1; const target: number = this.binding.files[m].valueTargets[id];
    const original: string = this.checked.files[m].receivers[id]; const object: number = this.childOf(m,id,EdgeRole.Object);
    if (original != "" && object >= 0) this.checked.files[m].receivers[id] = this.receiver(m,object,original);
    let made: string = "";
    if (selected >= 0 && owner >= 0) made = this.signature(this.types[owner][selected],signature,this.on(owner),on);
    else if (member >= 0 && this.binding.symbols[member].module >= 0) made = this.signature(this.symbols[member],signature,this.on(this.binding.symbols[member].module),on);
    else if (target >= 0 && this.binding.symbols[target].module >= 0) made = this.signature(this.symbols[target],signature,this.on(this.binding.symbols[target].module),on);
    else if (this.childOf(m,id,EdgeRole.Expression) >= 0) made = this.view(signature,on);
    else { this.builtin(m,id,on); return; }
    this.checked.files[m].signatures[id] = made; const settled: boolean = this.checked.files[m].settled.has(id); if (settled) { this.checked.files[m].types[id] = this.view(t,on); if (this.checked.files[m].conversions[id] != "") this.checked.files[m].conversions[id] = this.view(this.checked.files[m].conversions[id],on); this.checked.files[m].settled.set(id,functionReturn(made)); return; }
    const returned: string = functionReturn(signature); this.convertTo(m,id,functionClose(signature) < 0 ? this.view(t,on) : this.relate(returned,functionReturn(made),t,on));
  }
  // Lo que hace el runtime de C++: recibe y devuelve los contenedores por valor, con lo que guardan
  // ya compartido (map devuelve un vector<Ref> recién hecho, que pasa a ser un rc).
  builtin(m: number, id: number, on: boolean): void {
    const t: string = this.types[m][id]; const signature: string = this.checked.files[m].signatures[id]; const target: number = this.binding.files[m].valueTargets[id]; const receiver: string = this.checked.files[m].receivers[id]; const method: string = this.attributeOf(m,id,AttributeKind.Method);
    if (body0(receiver).endsWith("[]") || ["Map","Set","WeakMap","WeakSet"].includes(genericBase(body0(receiver)))) { const object: number = this.childOf(m,id,EdgeRole.Object); if (object >= 0 && !this.sameView(m,object)) on = !on; }
    const shared: string = this.view(t,on); let made: string = this.view(signature,on); let own: string = shared; const body: string = body0(receiver);
    if (this.kindOf(m,id) == NodeKind.CallExpression) {
      const name: string = target >= 0 ? this.binding.symbols[target].name : "";
      if (["all","race","promiseAll","promiseRace"].includes(name)) { made = this.unwrapped(signature,on,true); own = this.loose(t,on); }
      else if (!["match","move","ref","constRef","ok","err","resultOk","resultErr","print","write","printError","writeError","setTimeout","setInterval","String"].includes(name) && !name.startsWith("optional") && !name.startsWith("result")) { made = this.view(signature,false); own = this.view(t,false); }
    } else if (body.startsWith("!")) {
      // Promise.reject(error): el error viaja compartido, como en throw.
      made = body == "!Promise" && method == "reject" ? this.view(signature,on) : this.unwrapped(signature,on,body != "!Object" && body != "!Array");
      if (method == "allSettled") own = "Promise<" + sharedBody(this.view(sharedBody(semanticElement(sharedBody(genericArguments(t)[0]))),on)) + "[]>";
      else own = method == "entries" || (method == "from" && this.fromMap(m,id)) ? this.pairs(t,on) : this.loose(t,on);
    } else if (body.endsWith("[]") || ["Map","Set"].includes(genericBase(body))) {
      if (["concat"].includes(method)) made = this.unwrapped(signature,on,false);
      if (method == "entries") own = this.pairs(t,on);
      else if (["map","filter","slice","splice","setLength","concat","flat","flatMap","toSorted","toReversed","toSpliced","with","keys","values"].includes(method)) own = genericBase(shared) == "Optional" ? "Optional<" + sharedBody(genericArguments(shared)[0]) + ">" : sharedBody(shared);
    } else if (!["Optional","Result","Promise","Generator","AsyncGenerator","weak","WeakMap","WeakSet"].includes(genericBase(body)) && body != "Console" && !semanticTuple(body)) { made = this.view(signature,false); own = this.view(t,false); }
    if (signature != "") this.checked.files[m].signatures[id] = made; this.convertTo(m,id,own);
  }
  // Array.from(mapa): sus pares salen del runtime por valor.
  fromMap(m: number, id: number): boolean { let inputs: number[] = []; for (const edge of this.graph.modules[m].cached.result.ast.nodes[id].edges) if (edge.role == EdgeRole.Args) inputs.push(edge.node); return inputs.length == 1 && genericBase(body0(this.types[m][inputs[0]])) == "Map"; }
  // El contenedor de fuera por valor; dentro de una promesa, lo que trae.
  loose(t: string, on: boolean): string { return genericBase(t) == "Promise" ? "Promise<" + sharedBody(this.view(genericArguments(t)[0],on)) + ">" : sharedBody(this.view(t,on)); }
  // [K, V][] por valor también en cada par.
  pairs(t: string, on: boolean): string { const element: string = sharedBody(this.view(t,on)); return element.endsWith("[]") ? sharedBody(semanticElement(element)) + "[]" : element; }
  unwrapped(signature: string, on: boolean, nested: boolean): string {
    if (functionClose(signature) < 0) return signature; let parameters: string[] = [];
    for (const parameter of functionParams(signature)) { const rest: string = parameter.startsWith("...") ? "..." : ""; const text: string = this.view(parameter.slice(rest.length,parameter.length),on); parameters.push(rest + (functionClose(text) >= 0 ? text : sharedBody(text))); }
    return "(" + parameters.join(",") + ")=>" + this.view(functionReturn(signature),on);
  }
}
// Pasa las tablas del checker a la vista de cada módulo. No hace nada si ningún módulo usa el modo.
export function usesRefObjects(graph: constRef<ModuleGraph>): boolean { for (const module of graph.modules) if (module.refObjects) return true; return false; }
export function shareObjects(graph: ModuleGraph, binding: BindingResult, checked: CheckResult): CheckResult { let sharing: ObjectSharing = new ObjectSharing(graph,binding,checked); sharing.run(); return sharing.checked; }
