import {profileBegin,profileEnd} from "../analysis/index";
import { IrDispatch, IrCleanupScope, IrTry, IrTryFrame, IrDiscriminant, IrRuntimeContract, IrType, IrSource, IrPlace, IrInstruction, IrBlock, IrFunction, IrModule, IrIssue, IrProject, IrAnnotation, IrWorker } from "./model";
import { irOperations, irOperationIndex } from "./operations";
import { ModuleGraph, claimGraph, workerLibrary } from "../modules/index";
import { linkWorkers } from "./workers";
import { shareObjects, usesRefObjects } from "./share";
import { BindingResult, bindingChild } from "../binder/index";
import { semanticArray, literalTypeText, dynamicType, restPosition, awaitReturned, ClassTree, tupleRest, bytesType, typedArrayElement, CheckResult, MetaNode, getMetaNodeIndex, collectVisibleFields, enclosingCallableInfo, formatMetaType, metaClassSymbol, sourceSliceOf, resourceFields, ResourceFields, readonlyMethodReceiver, functionParams, functionReturn, primitiveType, functionClose, numericType, semanticElement, semanticTuple, splitTypes, joinTypes, fixedArraySize, fixedArrayElement, canonicalSymbol, genericBase, genericArguments, replaceType, literalType, literalKind, literalValue, nativeNumericLiteral, nativeBinaryPromotion, nativeUnaryPromotion, NativeComptime, constantIntegerText, resourceType, resourceSubstitution, rewriteOperatorCall } from "../checker/index";
import { AstNode, NodeKind, EdgeRole, AttributeKind, nodeKindName, operatorMethodNames } from "../parser/index";
import { irNumericWidth, irNumericKind, irNumericSigned } from "./type-traits";
import { finishBorrows } from "./borrows";
import { preserveContracts } from "./contracts";
import { verifyIr } from "./verify";
import { irAssignable, irClassOf } from "./verify-shapes";
import { inferIntegers } from "./integers";
import { directCalls } from "./direct-calls";
import { moveLastUses } from "./last-use";
import { foldConstants } from "./const-fold";
import { progressDetail, readText } from "../platform/index";
import { decodeEscapes } from "../lexer/index";

function irIndex(values: number[], value: number): number { for (let i: number = 0; i < values.length; i = i+1) if (values[i] == value) return i; return -1; }

function memoryMode(text: string): string { const base: string = genericBase(text); return base == "ptr" || base == "constPtr" || base == "ref" || base == "constRef" || base == "readonly" || base == "rc" || base == "constRc" ? base : ""; }
function memoryInner(text: string): string { return memoryMode(text) == "" ? text : genericArguments(text)[0]; }
function borrowedType(text: string): boolean { return memoryMode(text) == "ref" || memoryMode(text) == "constRef"; }
function memoryValue(text: string): string { let value: string = text; while (memoryMode(value) != "") value = memoryInner(value); return value; }
function irSameNumbers(left: number[], right: number[]): boolean { if (left.length != right.length) return false; for (let i: number = 0; i < left.length; i = i+1) if (left[i] != right[i]) return false; return true; }

// Los fallos del lowering usan términos internos ("place", "contrato IR"...).
// Los que suelen ser errores del programa se explican; el resto se presenta
// como lo que es: algo que el checker aceptó pero etsc aún no sabe generar.
function userIrMessage(message: string): string {
  if (message == "Variable sin inicializador") return "La variable necesita un valor inicial\nayuda: añade '= valor' en la declaración";
  if (message == "Campo estático sin inicializador explícito") return "El campo static necesita un valor inicial explícito\nayuda: añade '= valor' en su declaración";
  if (message == "Declaración de función sin cuerpo y sin @cpp_native") return "La función no tiene cuerpo\nayuda: añade '{ ... }', o márcala con @cpp_native si está implementada en C++";
  if (message == "Ciclo de inicialización de módulos") return "Hay un ciclo de imports entre módulos cuyos valores globales dependen unos de otros\nayuda: mueve los valores compartidos a un módulo que no importe a los demás";
  if (message == "Argumento requerido ausente" || message == "Argumento de interfaz ausente") return "Falta un argumento obligatorio en la llamada";
  if (message.startsWith("Campo sin identidad de IR: ")) return "No se puede generar el acceso a '" + message.slice(27,message.length) + "' en esta posición\nnota: es una limitación de etsc, no un error de tipos\nayuda: si crees que el código es correcto, abre una issue con este ejemplo";
  return "etsc todavía no sabe generar código para esto: " + message + "\nnota: el programa pasó la comprobación de tipos; es una limitación del compilador\nayuda: reescribe esta parte de otra forma o abre una issue con este ejemplo";
}

// Símbolos que son un sitio en memoria (no funciones, clases ni módulos).
function localValue(kind: string): boolean {
  return kind == "VariableDeclaration" || kind == "UsingDeclaration" || kind == "ArrayBinding" || kind == "ObjectBinding" || kind == "Parameter" || kind == "ClassField" || kind == "InterfaceField" || kind == "receiver";
}
function isDerefKind(kind: string): boolean {
  return kind == "ref" || kind == "constRef" || kind == "ptr" || kind == "constPtr" || kind == "readonly" || kind == "rc" || kind == "constRc";
}
function isBorrowKind(kind: string): boolean {
  return kind == "ref" || kind == "constRef" || kind == "readonly";
}
// Lo que puede lanzar una excepción (o llamar a quien la lanza).
const throwingOps: string[] = ["call","callIndirect","interfaceCall","runtimeCall","intrinsic","backendEscape","resume","iterator","iterHasNext","iterNext","yield","taskCreate"];
// Un programa con null escrito, o con el RegExp global (cuyos métodos devuelven null), distingue null de undefined.
function usesNull(graph: constRef<ModuleGraph>, binding: constRef<BindingResult>): boolean {
  for (let m: number = 0; m < graph.modules.length; m = m+1) {
    for (const n of graph.modules[m].cached.result.ast.nodes) if (n.kind == NodeKind.ImportDeclaration && n.get(AttributeKind.Form) == "implicit" && n.get(AttributeKind.Source) == "estatic:regexp") return true;
    if (m < binding.files.length) for (const sid of binding.files[m].valueTargets) if (sid >= 0 && sid < binding.symbols.length && binding.symbols[sid].module < 0 && binding.symbols[sid].name == "null") return true;
  }
  return false;
}
export class IrLowering {
  // El programa tiene módulos con --ref-objects: sus tipos llegan ya como rc (share.ts).
  refs: boolean; seenPairs: Set<string>;
  // --inheritance (#535): las clases de la jerarquía que usa el programa, y las parejas (clase,
  // interfaz) en las que habrá que registrar también a las hijas que aparezcan después.
  tree: ClassTree; classTypes: number[]; laidOut: Set<number>; waiting: number[]; classFrom: number[]; classTo: number[];
  sharedSymbols: Set<number>; scopedSymbols: Set<number>; openGenerators: number[]; eventInputs: number[]; eventOutputs: number[]; interfaceFrom: number[]; interfaceTo: number[]; sharedFrom: number[]; sharedTo: number[];
  dispatchInterfaces: number[]; dispatchNames: string[]; dispatchSignatures: number[];
  contextFrom: string[]; contextTo: string[];
  graph: ModuleGraph; binding: BindingResult; checked: CheckResult; result: IrProject; resourceIndex: ResourceFields; typeIndex: Map<string,number>;
  module: number; currentFunction: number; block: number; symbols: number[]; breakTargets: number[]; continueTargets: number[];
  overrideNodes: number[]; overridePlaces: number[]; optionalActive: number[]; neverFunctions: number[];
  // #254: place del receptor de la última llamada que lo modifica (m.set, s.add, xs.push).
  mutatedPlace: number;
  // #273: texto y posición del JSON.parse constante que se construye al compilar.
  jsonText: string; jsonAt: number; jsonEscapes: boolean;
  // Los try abiertos, la última instrucción que puede lanzar (su nodo, o -1) y el error del catch.
  tries: rc<IrTryFrame>[]; thrower: number; caught: number;
  cleanupScopes: IrCleanupScope[]; breakDepths: number[]; continueDepths: number[];
  // Contexto de estatic:meta (#449): punto de llamada para callerName/callerLine/argText y salida de return en forEachField.
  metaCallModules: number[]; metaCallNodes: number[]; metaReturnTargets: number[]; metaReturnDepths: number[];
  // Copias hechas para leer de una unión: escribir en ellas se perdería.
  readOnlyPlaces: number[]; readOnlyFields: IrDiscriminant[];
  receiverOverride: number; preparedArguments: number[]; preparedCall: number;
  // Destino de la última referencia de valor de cada nodo (offset del módulo +
  // nodo), para no recorrer todas las referencias en cada consulta.
  // Por nodo (nodeOffsets[módulo] + nodo): su origen y su símbolo receptor.
  nodeOffsets: number[]; sourceIndex: number[]; sources: rc<IrSource>[]; receiverSymbols: number[]; symbolByIdentity: Map<string,number>;
  valueOffsets: number[]; lastValueTargets: number[]; readonlyReceivers: Map<string,boolean>;
  argumentSymbols: number[]; argumentValues: number[];
  // Algún módulo usa --any o --unknown: tipos que entran o salen de un any, sus interfaces, los nombres que se piden y lo ya mirado.
  dynamics: boolean; anyReady: boolean; anyTypes: Set<number>; anyInterfaces: number[]; anyNames: Set<string>; anySeen: Set<string>; anyExits: number[]; anyResults: number[]; anyLinks: number[];
  functionModules: number[]; functionNodes: number[]; globalSymbols: number[]; orderState: number[];
  constructor(graph: ModuleGraph, binding: BindingResult, checked: CheckResult) {
    this.openGenerators = []; this.eventInputs = []; this.eventOutputs = []; this.tree = new ClassTree(graph,binding,checked); this.classTypes = []; this.laidOut = new Set<number>(); this.waiting = []; this.classFrom = []; this.classTo = [];
    this.refs = usesRefObjects(graph); this.seenPairs = new Set<string>(); this.sharedSymbols = new Set<number>(); this.scopedSymbols = new Set<number>(); for (const capture of checked.captures) { if (["shared","scoped"].includes(capture.mode)) this.sharedSymbols.add(capture.symbol); if (capture.mode == "scoped") this.scopedSymbols.add(capture.symbol); } this.interfaceFrom = []; this.interfaceTo = []; this.sharedFrom = []; this.sharedTo = []; this.dispatchInterfaces = []; this.dispatchNames = []; this.dispatchSignatures = [];
    this.anyReady = false; this.dynamics = false; for (const item of graph.modules) if (item.anyValues || item.unknownValues) this.dynamics = true; this.anyTypes = new Set<number>(); this.anyInterfaces = []; this.anyNames = new Set<string>(); this.anyNames.add("toString"); this.anyNames.add("toJSON"); this.anySeen = new Set<string>(); this.anyExits = []; this.anyResults = []; this.anyLinks = [];
    this.contextFrom = []; this.contextTo = [];
    this.graph = graph; claimGraph(this.graph); this.binding = binding; this.checked = checked; this.result = new IrProject(); this.result.refObjects = this.refs; this.resourceIndex = new ResourceFields(); this.typeIndex = new Map<string,number>(); this.result.nulls = usesNull(graph,binding); this.jsonText = ""; this.jsonAt = 0; this.jsonEscapes = false;
    this.nodeOffsets = []; this.sourceIndex = []; this.sources = []; this.receiverSymbols = []; this.symbolByIdentity = new Map<string,number>();
    this.valueOffsets = []; this.lastValueTargets = []; this.readonlyReceivers = new Map<string,boolean>();
    this.tries = []; this.thrower = -1; this.caught = -1; this.module = 0; this.currentFunction = -1; this.block = 0; this.symbols = []; this.breakTargets = []; this.continueTargets = [];
    this.overrideNodes = []; this.overridePlaces = []; this.neverFunctions = []; this.optionalActive = []; this.mutatedPlace = -1;
    this.cleanupScopes = []; this.breakDepths = []; this.continueDepths = []; this.readOnlyPlaces = []; this.readOnlyFields = [];
    this.metaCallModules = []; this.metaCallNodes = []; this.metaReturnTargets = []; this.metaReturnDepths = [];
    this.receiverOverride = -1; this.preparedArguments = []; this.preparedCall = -1;
    this.argumentSymbols = []; this.argumentValues = [];
    this.functionModules = []; this.functionNodes = []; this.globalSymbols = []; this.orderState = [];
  }
  node(id: number): rc<AstNode> { return this.graph.modules[this.module].cached.result.ast.nodes[id]; }
  readonlyReceiver(module: number, node: number): boolean {
    const key: string = numberToString(module) + ":" + numberToString(node); const known: Optional<boolean> = this.readonlyReceivers.get(key);
    if (known.isPresent()) return known.value();
    const isReadonly: boolean = readonlyMethodReceiver(this.binding,this.checked,module,node); this.readonlyReceivers.set(key,isReadonly); return isReadonly;
  }
  // Lecturas de un nodo sin copiarlo: node() devuelve una copia del AstNode.
  kindOf(id: number): NodeKind { return this.graph.modules[this.module].cached.result.ast.nodes[id].kind; }
  attributeOf(id: number, name: AttributeKind): string { return this.graph.modules[this.module].cached.result.ast.nodes[id].get(name); }
  childOf(id: number, role: EdgeRole): number { for (const edge of this.graph.modules[this.module].cached.result.ast.nodes[id].edges) if (edge.role == role) return edge.node; return -1; }
  source(id: number): rc<IrSource> {
    // Un origen por nodo, compartido por todas sus instrucciones.
    const key: number = this.nodeOffsets[this.module]+id;
    if (this.sourceIndex[key] >= 0) return this.sources[this.sourceIndex[key]];
    const made: rc<IrSource> = this.newSource(id); this.sourceIndex[key] = this.sources.length; this.sources.push(made); return made;
  }
  newSource(id: number): rc<IrSource> {
    const n = this.node(id);
    let source: rc<IrSource> = new IrSource(this.checked.moduleRecords[this.module].id,this.checked.moduleRecords[this.module].sourceHash,this.graph.modules[this.module].file,id,n.start.offset,n.end.endOffset);
    if (n.generatedId != "") { source.generatedId = n.generatedId; source.generatedStart = n.generatedStart.offset; source.generatedEnd = n.generatedEnd.endOffset; } return source;
  }
  variantCount(): number { let total: number = 0; for (let at: number = 0; at < this.result.typeDefinitions.length; at = at+1) total = total+this.result.typeDefinitions[at].variants.length; return total; }
  fail(id: number, message: string): void { { const pendingPush = new IrIssue("IR_UNSUPPORTED",userIrMessage(message),this.source(id)); this.result.diagnostics.push(pendingPush); } }
  resolved(text: string): string {
    for (let at: number = this.contextFrom.length-1; at >= 0; at = at-1) text = replaceType(text,this.contextFrom[at],this.contextTo[at]);
    if (this.currentFunction >= 0) for (let at: number = 0; at < this.result.functions[this.currentFunction].substitutionFrom.length; at = at+1) text = replaceType(text,this.result.functions[this.currentFunction].substitutionFrom[at],this.result.functions[this.currentFunction].substitutionTo[at]);
    return this.checked.keyed ? this.settleKeys(text,0) : text;
  }
  // T[K] ($at<T,K>) y keyof T de una función o clase genérica, en esta instancia.
  settleKeys(text: string, id: number): string {
    for (const word of ["keyof<","$at<"]) {
      let at: number = text.lastIndexOf(word);
      while (at >= 0) {
        const open: number = at + word.length; let depth: number = 1; let end: number = open; while (end < text.length && depth > 0) { const c: string = text.charAt(end); if (c == "<") depth = depth + 1; else if (c == ">" && text.charAt(end - 1) != "=") depth = depth - 1; end = end + 1; }
        const parts: string[] = splitTypes(text.slice(open,end - 1),","); const inner: string = parts[0]; let found: string = "";
        if (inner.indexOf("@",0) < 0 && (parts.length < 2 || parts[1].indexOf("@",0) < 0)) {
          const shape = this.result.typeDefinitions[this.typeId(memoryValue(inner),id)]; let kinds: string[] = [];
          if (word == "keyof<") { for (const name of shape.names) kinds.push(literalTypeText("string",name)); }
          else for (const key of splitTypes(parts[1],"|")) for (let field: number = 0; field < shape.names.length; field = field + 1) if (shape.names[field] == literalValue(key) && !kinds.includes(this.result.types[shape.fields[field]])) kinds.push(this.result.types[shape.fields[field]]);
          found = joinTypes(kinds,"|"); if (text.charAt(end) == "[") found = semanticArray(found).slice(0,semanticArray(found).length - 2); text = text.slice(0,at) + found + text.slice(end,text.length);
        }
        at = at > 0 ? text.slice(0,at).lastIndexOf(word) : -1;
      }
    }
    return text;
  }
  resourceKind(text: string): boolean {
    if (!this.resourceIndex.built) this.resourceIndex = resourceFields(this.graph,this.binding);
    return resourceType(this.graph,this.binding,this.checked,this.resourceIndex,text,[]);
  }
  typeId(input: string, id: number): number {
    let text: string = this.resolved(input);
    // #236: el never estrechado (!never) es el mismo never.
    if (text == "!never") text = "never"; if (this.dynamics && dynamicType(text)) text = "any";
    while (genericBase(text) == "pack" && genericArguments(text).length == 1 && genericBase(genericArguments(text)[0]) == "pack") text = genericArguments(text)[0];
    // Índice de tipos: antes una búsqueda lineal por cada consulta (#344).
    const known: Optional<number> = this.typeIndex.get(text); if (known.isPresent()) return known.value();
    return this.newType(text,id);
  }
  newType(text: string, id: number): number {
    const index: number = this.result.types.length; this.result.types.push(text); this.typeIndex.set(text,index); this.result.typeDefinitions.push(new IrType("pending"));
    if (text == "" || text == "!error" || text.startsWith("!")) { this.fail(id,"Tipo incompleto: "+text); this.result.typeDefinitions[index].kind = "invalid"; return index; }
    let kind: string = ""; let arguments: string[] = [];
    const mode: string = memoryMode(text); const nominal: number = canonicalSymbol(text);
    if (primitiveType(text)) kind = "scalar"; else if (text == "any") kind = "any";
    else if (literalType(text)) { kind = "literal"; this.result.typeDefinitions[index].discriminatorValue = literalValue(text); this.result.typeDefinitions[index].discriminatorType = this.typeId(literalKind(text),id); }
    else if (mode != "") { kind = mode; arguments.push(memoryInner(text)); }
    else if (functionClose(text) >= 0) { kind = "function"; arguments = functionParams(text); arguments.push(functionReturn(text)); }
    else if (text.endsWith("[]")) { kind = "array"; arguments.push(semanticElement(text)); }
    else if (fixedArraySize(text) >= 0) { kind = "fixedArray"; arguments.push(fixedArrayElement(text)); this.result.typeDefinitions[index].length = fixedArraySize(text); }
    else if (semanticTuple(text)) {
      // #233: [A, ...T[]] es la tupla (A, T[]): la cola es su último componente (tag "rest").
      kind = "tuple"; arguments = splitTypes(text.slice(1,text.length-1),",");
      if (tupleRest(text) != "") { const last: string = arguments[arguments.length-1].trim(); arguments[arguments.length-1] = last.slice(3,last.length); this.result.typeDefinitions[index].tag = "rest"; }
    }
    else if (splitTypes(text,"|").length > 1) { kind = "sum"; arguments = splitTypes(text,"|"); }
    else if (splitTypes(text,"&").length > 1) { kind = "intersection"; arguments = splitTypes(text,"&"); }
    else if (genericBase(text) == "variant") { kind = "variant"; this.variantShape(index,text,id); }
    else if (nominal >= 0 && nominal < this.binding.symbols.length) {
      const owner = this.binding.symbols[nominal]; kind = (owner.kind == "EnumDeclaration" ? "enum" : owner.kind == "UnionDeclaration" ? "union" : owner.kind == "InterfaceDeclaration" ? "interface" : "record");
      this.result.typeDefinitions[index].symbolId = this.checked.symbolIds[nominal];
      arguments = genericArguments(text); const declaration = this.graph.modules[owner.module].cached.result.ast.nodes[owner.node]; let tokens: string[] = [];
      for (const e of declaration.edges) if (e.role == EdgeRole.TypeParameters) tokens.push("@"+numberToString(this.binding.files[owner.module].declarations[e.node]));
      if (kind == "enum") arguments.push(declaration.get(AttributeKind.Underlying));
      if (kind == "union") {
        for (const e of declaration.edges) if (e.role == EdgeRole.Variants) { const pendingPush = this.typeId("variant<"+text+","+numberToString(e.node)+">",id); this.result.typeDefinitions[index].variants.push(pendingPush); }
        if (this.result.typeDefinitions[index].variants.length > 0) {
          const first: number = this.result.typeDefinitions[index].variants[0];
          for (let field: number = 0; field < this.result.typeDefinitions[first].names.length; field = field+1) {
            const name: string = this.result.typeDefinitions[first].names[field]; let fields: string[] = []; let common: boolean = true;
            for (const variant of this.result.typeDefinitions[index].variants) { let found: boolean = false; for (let at: number = 0; at < this.result.typeDefinitions[variant].names.length; at = at+1) if (this.result.typeDefinitions[variant].names[at] == name) { found = true; const text: string = this.result.types[this.result.typeDefinitions[variant].fields[at]]; if (!fields.includes(text)) fields.push(text); } if (!found) common = false; }
            if (common) { this.result.typeDefinitions[index].names.push(name); { const pendingPush = this.typeId(joinTypes(fields,"|"),id); this.result.typeDefinitions[index].fields.push(pendingPush); } }
          }
        }
      }
      const parent: string = kind == "record" ? this.tree.base(text) : "";
      if (parent != "") {
        if (declaration.get(AttributeKind.Abstract) == "true") this.result.typeDefinitions[index].tag = "abstract";
        const base: number = this.typeId(parent,id); this.result.typeDefinitions[index].discriminatorType = base; this.classTypes.push(index); this.result.typeDefinitions[index].kind = kind;
        // El padre se está construyendo (tiene un campo de esta clase): los campos, cuando acabe.
        if (!this.laidOut.has(base)) this.waiting.push(index); else this.childFields(index,id);
      } else if (kind == "record" && this.graph.modules[owner.module].inheritance) this.classFields(index,id);
      else for (let field: number = 0; field < this.binding.symbols.length; field = field+1) {
        const member = this.binding.symbols[field];
        if (member.module != owner.module || (member.scope) < 0 || this.binding.scopes[member.scope].node != owner.node || !["ClassField","InterfaceField"].includes(member.kind)) continue;
        const fieldNode = this.graph.modules[member.module].cached.result.ast.nodes[member.node]; if (fieldNode.get(AttributeKind.IsStatic) == "true") continue;
        let value: string = this.checked.symbolTypes[field];
        for (let at: number = 0; at < tokens.length && at < arguments.length; at = at+1) value = replaceType(value,tokens[at],arguments[at]);
        const fieldType: number = this.typeId(value,id); this.result.typeDefinitions[index].fields.push(fieldType); this.result.typeDefinitions[index].names.push(member.name);
      }
    } else if (["Optional","Result","Map","Set","Promise","Generator","AsyncGenerator","IteratorResult","pack","variant","iterator","weak","WeakMap","WeakSet"].includes(genericBase(text))) { kind = genericBase(text); arguments = genericArguments(text); }
    else if (text.startsWith("@")) kind = "parameter";
    else {
      for (const symbol of this.binding.symbols) if (symbol.kind == "builtin-type" && symbol.name == text) kind = "runtime";
      if (kind == "") { this.fail(id,"Tipo sin contrato IR: "+text); kind = "invalid"; }
    }
    this.result.typeDefinitions[index].kind = kind;
    this.result.typeDefinitions[index].numericKind = irNumericKind(text); this.result.typeDefinitions[index].bits = irNumericWidth(text); this.result.typeDefinitions[index].isSigned = irNumericSigned(text);
    for (let at: number = 0; at < arguments.length; at = at+1) { let argument: string = arguments[at]; if (argument.startsWith("...")) argument = argument.slice(3,argument.length); { const pendingPush = this.typeId(argument,id); this.result.typeDefinitions[index].arguments.push(pendingPush); } }
    if (kind == "interface") {
      const owner = this.binding.symbols[nominal];
      for (const e of this.graph.modules[owner.module].cached.result.ast.nodes[owner.node].edges) if (e.role == EdgeRole.Methods) {
        const member: number = this.binding.files[owner.module].declarations[e.node];
        this.result.typeDefinitions[index].methods.push(this.binding.symbols[member].name);
        { const pendingPush = this.typeId(this.memberType(text,member),id); this.result.typeDefinitions[index].methodTypes.push(pendingPush); }
      }
    }
    if (kind == "intersection") for (const part of this.result.typeDefinitions[index].arguments) {
      const shape = this.result.typeDefinitions[part];
      for (let at: number = 0; at < shape.names.length; at = at+1) if (!this.result.typeDefinitions[index].names.includes(shape.names[at])) { this.result.typeDefinitions[index].names.push(shape.names[at]); this.result.typeDefinitions[index].fields.push(shape.fields[at]); }
      for (let at: number = 0; at < shape.methods.length; at = at+1) { this.result.typeDefinitions[index].methods.push(shape.methods[at]); this.result.typeDefinitions[index].methodTypes.push(shape.methodTypes[at]); }
    }
    this.result.typeDefinitions[index].resource = !["ref","constRef","readonly"].includes(kind) && this.resourceKind(text);
    if (this.tree.any && kind == "record" && this.result.typeDefinitions[index].discriminatorType < 0) { if (nominal >= 0 && this.graph.modules[this.binding.symbols[nominal].module].cached.result.ast.nodes[this.binding.symbols[nominal].node].get(AttributeKind.Abstract) == "true") this.result.typeDefinitions[index].tag = "abstract"; this.finishLayout(index,id); }
    return index;
  }
  // Los campos de una hija: los del padre, en su orden, y después los suyos.
  childFields(index: number, id: number): void {
    const base: number = this.result.typeDefinitions[index].discriminatorType; this.result.typeDefinitions[index].names = this.result.typeDefinitions[base].names; this.result.typeDefinitions[index].fields = this.result.typeDefinitions[base].fields;
    this.classFields(index,id); this.finishLayout(index,id);
  }
  // Primero las propiedades del constructor, como en el objeto de JavaScript.
  classFields(index: number, id: number): void { this.addFields(index,true,id); this.addFields(index,false,id); }
  addFields(index: number, properties: boolean, id: number): void {
    const text: string = this.result.types[index]; const owner = this.binding.symbols[canonicalSymbol(text)]; const arguments: string[] = genericArguments(text); let tokens: string[] = [];
    for (const e of this.graph.modules[owner.module].cached.result.ast.nodes[owner.node].edges) if (e.role == EdgeRole.TypeParameters) tokens.push("@"+numberToString(this.binding.files[owner.module].declarations[e.node]));
    for (let field: number = 0; field < this.binding.symbols.length; field = field+1) {
      const member = this.binding.symbols[field]; if (member.module != owner.module || (member.scope) < 0 || this.binding.scopes[member.scope].node != owner.node || member.kind != "ClassField" || (this.graph.modules[member.module].cached.result.ast.nodes[member.node].kind == NodeKind.Parameter) != properties || this.result.typeDefinitions[index].names.includes(member.name)) continue;
      if (this.graph.modules[member.module].cached.result.ast.nodes[member.node].get(AttributeKind.IsStatic) == "true") continue;
      let value: string = this.checked.symbolTypes[field]; for (let at: number = 0; at < tokens.length && at < arguments.length; at = at+1) value = replaceType(value,tokens[at],arguments[at]);
      this.result.typeDefinitions[index].names.push(member.name); { const fieldType: number = this.typeId(value,id); this.result.typeDefinitions[index].fields.push(fieldType); }
    }
  }
  finishLayout(index: number, id: number): void {
    this.laidOut.add(index); const waiting: number[] = this.waiting; this.waiting = [];
    for (const child of waiting) if (this.result.typeDefinitions[child].discriminatorType == index) this.childFields(child,id); else this.waiting.push(child);
  }
  // Cada clase concreta es una variante de sus padres, y cumple las interfaces que cumplen ellos.
  closeClasses(id: number): void {
    for (let c: number = 0; c < this.classTypes.length; c = c+1) {
      const index: number = this.classTypes[c]; let at: number = this.result.typeDefinitions[index].discriminatorType;
      while (at >= 0) { this.selfVariant(at); if (this.result.typeDefinitions[index].tag != "abstract" && !this.result.typeDefinitions[at].variants.includes(index)) this.result.typeDefinitions[at].variants.push(index); at = this.result.typeDefinitions[at].discriminatorType; }
    }
    for (let at: number = 0; at < this.classFrom.length; at = at+1) { const known: number[] = this.result.typeDefinitions[this.classFrom[at]].variants; for (const concrete of known) if (concrete != this.classFrom[at]) this.sharedImplementation(concrete,this.classTo[at],id); }
    for (let at: number = 0; at < this.dispatchInterfaces.length; at = at+1) if (this.result.typeDefinitions[this.dispatchInterfaces[at]].kind == "record") { const known: number[] = this.result.typeDefinitions[this.dispatchInterfaces[at]].variants; for (const concrete of known) this.concreteDispatch(concrete,this.dispatchInterfaces[at],this.dispatchNames[at],this.dispatchSignatures[at],id); }
  }
  selfVariant(index: number): void { if (this.result.typeDefinitions[index].variants.length == 0 && this.result.typeDefinitions[index].tag != "abstract") this.result.typeDefinitions[index].variants.push(index); }
  classPair(from: number, to: number): void {
    if (!this.tree.any || this.result.typeDefinitions[from].kind != "record") return;
    for (let at: number = 0; at < this.classFrom.length; at = at+1) if (this.classFrom[at] == from && this.classTo[at] == to) return; this.classFrom.push(from); this.classTo.push(to);
  }
  valueType(value: number): number { return value >= 0 ? this.result.functions[this.currentFunction].values[value] : -1; }
  // Identifier/member chains whose place can be computed again without side effects.
  purePlace(id: number): boolean {
    const n = this.node(id);
    if (n.kind == NodeKind.IdentifierExpression) return true;
    if (n.kind == NodeKind.MemberExpression) return this.purePlace(bindingChild(n,EdgeRole.Object));
    return false;
  }
  unwrappedPlace(id: number, expected: number): number {
    let place: number = this.materialize(id); let count: number = 0;
    while (place >= 0 && this.result.functions[this.currentFunction].places[place].typeId != expected && count < 8) {
      const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place].typeId]; if (!isDerefKind(shape.kind)) break;
      place = this.projection(place,"deref",shape.arguments[0],-1,-1,id); count = count+1;
    }
    return place;
  }
  argumentValue(id: number, formal: string): number {
    // f(undefined) con un parámetro T | undefined: un Optional<T> vacío.
    if (this.isUndefined(id) && genericBase(formal) == "Optional") return this.emit("none",this.typeId(formal,id),[],-1,-1,this.emptyKind(id),id);
    if (this.dynamics && this.isUndefined(id) && dynamicType(formal)) return this.anyValue(id);
    const expected: number = this.typeId(formal,id); const actual: number = this.typeId(this.checked.files[this.module].types[id],id);
    const expectedKind: string = this.result.typeDefinitions[expected].kind;
    if ((expectedKind == "ref" || expectedKind == "constRef") && actual != expected) {
      const n = this.node(id); const value: number = n.kind == NodeKind.NamedArgumentExpression ? bindingChild(n,EdgeRole.Value) : id;
      const inner: number = this.result.typeDefinitions[expected].arguments[0];
      let p: number = this.exactView(this.unwrappedPlace(value,inner),inner,id);
      if (this.refs && p >= 0 && this.result.functions[this.currentFunction].places[p].typeId != inner) {
        // La librería guarda los objetos por valor: se le presta una copia, que solo puede leer.
        if (this.result.typeDefinitions[expected].kind == "ref") { this.fail(id,"no se puede prestar para modificar algo que guarda objetos compartidos a una función de un módulo sin --ref-objects"); return -1; }
        const copy: number = this.local(-1,inner,false,id); this.emit("store",-1,[this.convert(this.emit("load",this.result.functions[this.currentFunction].places[p].typeId,[],p,-1,"",id),inner,id)],copy,-1,"",id); p = copy;
      }
      return this.emit("borrow",expected,[],p,-1,this.result.typeDefinitions[expected].kind,id);
    }
    return this.expression(id);
  }
  rootPlace(id: number): number {
    for (let at: number = this.overrideNodes.length-1; at >= 0; at = at-1) if (this.overrideNodes[at] == id) return this.overridePlaces[at];
    if (this.chainCall(id)) return this.chainedPlace(id);
    const n = this.node(id);
    if (n.kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "value!") return this.requiredPlace(id);
    if (n.kind == NodeKind.IdentifierExpression) {
      let p: number = this.place(this.reference(id),id); if (p < 0) return p;
      if (this.dynamics) { const loose: number = this.anyPlace(p,id); if (loose >= 0) return this.dyn(id) ? loose : this.keepAny(this.convert(this.emit("load",this.anyId(id),[],loose,-1,"",id),this.typeId(this.checked.files[this.module].types[id],id),id),id); }
      const actual: number = this.result.functions[this.currentFunction].places[p].typeId; const expected: number = this.typeId(this.checked.files[this.module].types[id],id);
      if (actual != expected && this.result.typeDefinitions[actual].kind == "union") p = this.projection(p,"checkedView",expected,-1,-1,id);
      else if (this.narrowedOptional(actual,expected)) p = this.projection(p,"checkedView",expected,-1,-1,id);
      else p = this.optionalUnionView(p,expected,id);
      return p;
    }
    if (this.dynamics && (n.kind == NodeKind.MemberExpression || n.kind == NodeKind.IndexExpression) && this.reference(id) < 0 && this.dyn(this.childOf(id,EdgeRole.Object))) return this.keepAny(this.expressionInner(id),id);
    if (n.kind == NodeKind.MemberExpression || n.kind == NodeKind.IndexExpression) {
      const bound: number = this.checked.files[this.module].members[id];
      if (bound >= 0 && this.globalSymbols.includes(bound)) return this.refs ? this.presentView(this.place(bound,id),this.typeId(this.optionalActive.includes(id) ? this.accessedType(id) : this.checked.files[this.module].types[id],id),id) : this.place(bound,id);
      const object: number = bindingChild(n,EdgeRole.Object); let base: number = this.materialize(object);
      if (base < 0) return -1;
      const actual: number = this.result.functions[this.currentFunction].places[base].typeId; const expected: number = this.overrideNodes.includes(object) ? actual : this.typeId(this.checked.files[this.module].types[object],object); if (actual != expected && this.result.typeDefinitions[actual].kind == "union") base = this.projection(base,"checkedView",expected,-1,-1,id); else if (actual != expected) base = this.optionalUnionView(base,expected,id);
      const baseType: number = this.result.functions[this.currentFunction].places[base].typeId;
      const mode: string = this.result.typeDefinitions[baseType].kind;
      if (isDerefKind(mode)) base = this.projection(base,"deref",this.result.typeDefinitions[baseType].arguments[0],-1,-1,id);
      if (!this.overrideNodes.includes(object)) base = this.sumView(base,this.typeId(memoryValue(this.resolved(this.checked.files[this.module].types[object])),object),id);
      const rawType: string = this.resolved(this.checked.files[this.module].types[id]);
      const typeId: number = this.typeId(this.optionalActive.includes(id) ? this.accessedType(id) : rawType,id);
      // #233: t[i] en una tupla con resto: un componente fijo o un elemento de la cola.
      const holder = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[base].typeId];
      if (n.kind == NodeKind.IndexExpression && holder.kind == "tuple" && holder.tag == "rest") {
        const at: number = nativeNumericLiteral(this.attributeOf(bindingChild(n,EdgeRole.Index),AttributeKind.Raw)).value; const fixedCount: number = holder.arguments.length - 1;
        if (at < fixedCount) return this.projection(base,"index",typeId,this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(at),id),-1,id);
        const tail: number = this.projection(base,"index",holder.arguments[fixedCount],this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(fixedCount),id),-1,id);
        return this.projection(tail,"index",typeId,this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(at - fixedCount),id),-1,id);
      }
      if (n.kind == NodeKind.IndexExpression && this.restKey(id) != "") { const parentType: number = this.result.functions[this.currentFunction].places[base].typeId; let field: number = -1; for (let at: number = 0; at < this.result.typeDefinitions[parentType].names.length; at = at+1) if (this.result.typeDefinitions[parentType].names[at] == this.restKey(id)) field = at; return this.projection(base,"field",typeId,-1,field,id); }
      if (n.kind == NodeKind.IndexExpression && this.refs && (holder.kind == "array" || holder.kind == "fixedArray") && holder.arguments[0] != typeId) return this.optionalUnionView(this.projection(base,"index",holder.arguments[0],this.expression(bindingChild(n,EdgeRole.Index)),-1,id),typeId,id);
      if (n.kind == NodeKind.IndexExpression) {
        // o[clave] con clave "a" | "b" o un enum: el campo que toque, que elige el código generado por su nombre.
        let index: number = this.expression(bindingChild(n,EdgeRole.Index)); if (["interface","record"].includes(holder.kind)) index = this.convert(index,this.typeId("string",id),id);
        return this.projection(base,"index",typeId,index,-1,id);
      }
      const name: string = n.get(AttributeKind.Member); const parentType: number = this.result.functions[this.currentFunction].places[base].typeId;
      let field: number = -1; for (let at: number = 0; at < this.result.typeDefinitions[parentType].names.length; at = at+1) if (this.result.typeDefinitions[parentType].names[at] == name) field = at;
      if (field < 0 && this.result.typeDefinitions[parentType].kind == "sum") {
        // Campo común a todas las alternativas: si es del mismo tipo en todas se proyecta como el de
        // un objeto; si no, se lee según la alternativa que haya (estatic_ts#497).
        field = this.sumField(parentType,name);
        if (field < 0) {
          const value: number = this.commonField(base,this.sumChoices(object,parentType),name,typeId,id); if (value < 0) return -1;
          const p: number = this.local(-1,typeId,false,id); this.emit("store",-1,[value],p,-1,"",id); this.track(p);
          let source: IrDiscriminant = new IrDiscriminant(); source.place = base; source.choices = this.sumChoices(object,parentType); source.name = name; this.readOnlyPlaces.push(p); this.readOnlyFields.push(source); return p;
        }
      }
      if (field < 0) { this.fail(id,"Campo sin identidad de IR: "+name); return -1; }
      // #213: un campo T | undefined ya comprobado (x.cause !== undefined) se lee como T.
      const fieldType: number = field < this.result.typeDefinitions[parentType].fields.length ? this.result.typeDefinitions[parentType].fields[field] : -1;
      if (this.narrowedOptional(fieldType,typeId)) return this.projection(this.projection(base,"field",fieldType,-1,field,id),"checkedView",typeId,-1,-1,id);
      if (fieldType >= 0 && fieldType != typeId && (this.result.typeDefinitions[fieldType].kind == "sum" || this.result.typeDefinitions[fieldType].kind == "Optional")) return this.optionalUnionView(this.projection(base,"field",fieldType,-1,field,id),typeId,id);
      if (this.refs && fieldType >= 0 && fieldType != typeId) return this.optionalUnionView(this.projection(base,"field",fieldType,-1,field,id),typeId,id);
      return this.projection(base,"field",typeId,-1,field,id);
    }
    this.fail(id,"La operación requiere un place"); return -1;
  }
  // Un place con exactamente ese tipo: si solo se sabe que es una de varias alternativas, una copia.
  exactView(p: number, expected: number, id: number): number {
    if (p < 0) return p; const actual: number = this.result.functions[this.currentFunction].places[p].typeId;
    if (actual == expected || this.result.typeDefinitions[actual].kind != "sum" || this.result.typeDefinitions[expected].kind != "sum") return p;
    const value: number = this.convert(this.emit(this.result.typeDefinitions[actual].resource ? "move" : "load",actual,[],p,-1,"",id),expected,id);
    const copy: number = this.local(-1,expected,false,id); this.emit("store",-1,[value],copy,-1,"",id); this.track(copy); this.readOnlyPlaces.push(copy); this.readOnlyFields.push(new IrDiscriminant()); return copy;
  }
  // Tras deshacer una referencia: la alternativa concreta que ya se conoce.
  sumView(p: number, expected: number, id: number): number {
    if (p < 0) return p; const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId];
    return shape.kind == "sum" && shape.arguments.includes(expected) ? this.projection(p,"checkedView",expected,-1,-1,id) : p;
  }
  // Alternativas posibles de una expresión en ese punto: las de su tipo ya estrechado.
  sumChoices(object: number, parentType: number): number[] {
    const all: number[] = this.result.typeDefinitions[parentType].arguments; if (this.overrideNodes.includes(object)) return all;
    let text: string = memoryValue(this.resolved(this.checked.files[this.module].types[object])); if (genericBase(text) == "Optional") text = genericArguments(text)[0];
    const known: number = this.typeId(text,object); if (known == parentType || this.result.typeDefinitions[known].kind != "sum") return all;
    let choices: number[] = []; for (const choice of all) if (this.result.typeDefinitions[known].arguments.includes(choice)) choices.push(choice);
    return choices.length == 0 ? all : choices;
  }
  // El objeto de una alternativa: ella misma o lo que hay detrás de su rc, ref…
  sumObject(choice: number): number { const shape = this.result.typeDefinitions[choice]; return isDerefKind(shape.kind) ? shape.arguments[0] : choice; }
  fieldIndex(typeId: number, name: string): number { const names: string[] = this.result.typeDefinitions[typeId].names; for (let at: number = 0; at < names.length; at = at+1) if (names[at] == name) return at; return -1; }
  // Campo con el mismo tipo en todas las alternativas: pasa a ser un campo de la suma.
  sumField(typeId: number, name: string): number {
    let fieldType: number = -1; const choices: number[] = this.result.typeDefinitions[typeId].arguments;
    for (const choice of choices) {
      const ck: string = this.result.typeDefinitions[choice].kind;
      const at: number = this.fieldIndex(choice,name); if (at < 0 || at >= this.result.typeDefinitions[choice].fields.length || ck == "Optional" || ck == "Result" || ck == "union" || ck == "sum") return -1;
      const own: number = this.result.typeDefinitions[choice].fields[at]; if (fieldType >= 0 && own != fieldType) return -1; fieldType = own;
    }
    this.result.typeDefinitions[typeId].names.push(name); this.result.typeDefinitions[typeId].fields.push(fieldType); return this.result.typeDefinitions[typeId].names.length - 1;
  }
  // En un rc<A> | rc<B>, instanceof A mira la alternativa rc<A>.
  testedChoice(input: number, target: number): number {
    let shape = this.result.typeDefinitions[input]; while (isBorrowKind(shape.kind)) shape = this.result.typeDefinitions[shape.arguments[0]];
    if (shape.kind == "sum" && !shape.arguments.includes(target)) for (const choice of shape.arguments) if (this.sumObject(choice) == target) return choice;
    return target;
  }
  typeTest(place: number, choice: number, id: number): number {
    const placeType: number = this.result.functions[this.currentFunction].places[place].typeId;
    const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[placeType]+">",id),[],place,-1,"constRef",id);
    const test: number = this.emit("typeTest",this.typeId("boolean",id),[view],-1,-1,"",id); const at: number = this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1;
    this.result.functions[this.currentFunction].blocks[this.block].instructions[at].signature = choice; return test;
  }
  // ¿Vale `key` ("string:ok") el campo `name` de lo que hay en `place`? Mirando solo qué alternativa
  // es, sin leer ni comparar textos; -1 si el tipo de cada alternativa no basta para saberlo.
  discriminate(place: number, choices: number[], name: string, key: string, id: number): number {
    let matches: number[] = []; let rest: number[] = [];
    for (const choice of choices) {
      const holder: number = this.sumObject(choice); const at: number = this.fieldIndex(holder,name); if (at < 0 || at >= this.result.typeDefinitions[holder].fields.length) return -1;
      const own: string = this.result.types[this.result.typeDefinitions[holder].fields[at]]; let included: boolean = false; const parts: string[] = splitTypes(own,"|");
      for (const part of parts) { if (!literalType(part)) return -1; if (this.literalKey(part) == key) included = true; }
      if (included && parts.length > 1) return -1;
      if (included) matches.push(choice); else rest.push(choice);
    }
    const truth: number = this.typeId("boolean",id);
    if (matches.length == 0) return this.emit("constant",truth,[],-1,-1,"false",id);
    if (rest.length == 0) return this.emit("constant",truth,[],-1,-1,"true",id);
    if (matches.length == 1) return this.typeTest(place,matches[0],id);
    if (rest.length == 1) return this.emit("unary",truth,[this.typeTest(place,rest[0],id)],-1,-1,"!",id);
    return -1;
  }
  literalKey(text: string): string {
    if (literalKind(text) != "number") return literalKind(text) + ":" + literalValue(text);
    const raw: string = literalValue(text); const negative: boolean = raw.startsWith("-"); const value = nativeNumericLiteral(negative ? raw.slice(1,raw.length) : raw);
    return "number:" + (negative && value.value != 0 ? "-" : "") + numberToString(value.value);
  }
  // r.kind con r una unión de objetos: su objeto y sus alternativas; place -1 en otro caso.
  discriminant(id: number): IrDiscriminant {
    let found: IrDiscriminant = new IrDiscriminant(); if (id < 0 || this.kindOf(id) != NodeKind.MemberExpression || this.attributeOf(id,AttributeKind.Optional) == "true" || this.chainCall(id)) return found;
    const member: number = this.checked.files[this.module].members[id]; if (member >= 0 && this.globalSymbols.includes(member)) return found;
    const object: number = this.childOf(id,EdgeRole.Object); if (object < 0 || this.checked.files[this.module].types[object] == "") return found;
    const declared: string = memoryValue(this.resolved(this.checked.files[this.module].types[object])); if (splitTypes(declared,"|").length < 2 || this.result.typeDefinitions[this.typeId(declared,object)].kind != "sum") return found;
    let place: number = this.materialize(object); if (place < 0) return found;
    let shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place].typeId];
    if (isDerefKind(shape.kind)) { place = this.projection(place,"deref",shape.arguments[0],-1,-1,id); shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place].typeId]; }
    if (shape.kind != "sum") return found;
    found.place = place; found.choices = this.sumChoices(object,this.result.functions[this.currentFunction].places[place].typeId); found.name = this.attributeOf(id,AttributeKind.Member); return found;
  }
  // Clave de un literal escrito en el código; "" si no lo es.
  constantKey(id: number): string {
    if (id < 0) return ""; const n = this.node(id); if (n.kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "-") { const inner: string = this.constantKey(bindingChild(n,EdgeRole.Operand)); return inner.startsWith("number:") && inner != "number:0" ? "number:-" + inner.slice(7,inner.length) : ""; }
    if (n.kind != NodeKind.LiteralExpression) return ""; const kind: string = n.get(AttributeKind.LiteralType);
    if (kind == "number") return "number:" + numberToString(nativeNumericLiteral(n.get(AttributeKind.Raw) == "" ? n.get(AttributeKind.Value) : n.get(AttributeKind.Raw)).value);
    return kind == "string" || kind == "boolean" ? kind + ":" + n.get(AttributeKind.Value) : "";
  }
  // Escribir en un campo que se leyó con commonField: en la alternativa que haya.
  storeCommon(p: number, value: number, id: number): void {
    const known: number = this.readOnlyPlaces.indexOf(p); if (known < 0) return; const source: IrDiscriminant = this.readOnlyFields[known];
    const valueType: number = this.valueType(value); const join: number = this.newBlock(id);
    for (let at: number = 0; at < source.choices.length; at = at+1) {
      const holder: number = this.sumObject(source.choices[at]); const field: number = this.fieldIndex(holder,source.name);
      if (this.result.typeDefinitions[holder].fields[field] != valueType) { this.fail(id,"No se puede modificar '"+source.name+"': no es del mismo tipo en todas las alternativas; estrecha antes la unión"); return; }
      let next: number = -1; if (at < source.choices.length - 1) { const yes: number = this.newBlock(id); next = this.newBlock(id); this.terminate("branch",this.typeTest(source.place,source.choices[at],id),[yes,next],id); this.block = yes; }
      let place: number = this.projection(source.place,"checkedView",source.choices[at],-1,-1,id); if (holder != source.choices[at]) place = this.projection(place,"deref",holder,-1,-1,id);
      this.emit("store",-1,[value],this.projection(place,"field",valueType,-1,field,id),-1,"",id); this.terminate("jump",-1,[join],id);
      if (next >= 0) this.block = next;
    }
    this.block = join;
  }
  // Lee el campo `name` de la alternativa que haya, convertido al tipo común.
  commonField(place: number, choices: number[], name: string, typeId: number, id: number): number {
    if (this.result.types[typeId] == "boolean") { const known: number = this.discriminate(place,choices,name,"boolean:true",id); if (known >= 0) return known; }
    if (this.result.typeDefinitions[typeId].resource) { this.fail(id,"No se puede leer '"+name+"' de una unión: es un recurso; estrecha antes la unión"); return -1; }
    const result: number = this.local(-1,typeId,false,id); this.track(result); const join: number = this.newBlock(id);
    for (let at: number = 0; at < choices.length; at = at+1) {
      const holder: number = this.sumObject(choices[at]); const field: number = this.fieldIndex(holder,name);
      if (field < 0 || field >= this.result.typeDefinitions[holder].fields.length) { this.fail(id,"Campo sin identidad de IR: "+name); return -1; }
      const own: number = this.result.typeDefinitions[holder].fields[field]; let next: number = -1;
      if (at < choices.length - 1) { const yes: number = this.newBlock(id); next = this.newBlock(id); this.terminate("branch",this.typeTest(place,choices[at],id),[yes,next],id); this.block = yes; }
      let value: number = -1; const text: string = this.result.types[own];
      if (literalType(text) && splitTypes(text,"|").length == 1) value = this.emit("constant",this.typeId(literalKind(text),id),[],-1,-1,literalValue(text),id);
      else {
        let source: number = this.projection(place,"checkedView",choices[at],-1,-1,id); if (holder != choices[at]) source = this.projection(source,"deref",holder,-1,-1,id);
        value = this.emit("load",own,[],this.projection(source,"field",own,-1,field,id),-1,"",id);
      }
      this.emit("store",-1,[this.convert(this.readValue(value,id),typeId,id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
      if (next >= 0) this.block = next;
    }
    this.block = join; return this.emit("load",typeId,[],result,-1,"",id);
  }
  // r.value, r.reason y r.status de Promise.allSettled: se calculan, no son campos.
  settledField(id: number): boolean {
    const n = this.node(id); if (n.kind != NodeKind.MemberExpression || !["status","value","reason"].includes(n.get(AttributeKind.Member))) return false;
    return genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[bindingChild(n,EdgeRole.Object)]))) == "Result";
  }
  // lista.length o mapa.size: tampoco (if (lista.length), while (cola.length)).
  sizeField(id: number): boolean {
    const n = this.node(id); return n.kind == NodeKind.MemberExpression && ["length","size"].includes(n.get(AttributeKind.Member)) && this.checked.files[this.module].members[id] < 0;
  }
  materialize(id: number): number {
    const n = this.node(id);
    if (!this.refs && n.kind == NodeKind.AssignmentExpression && this.mapIndex(bindingChild(n,EdgeRole.Target))) { this.fail(id,"r[k] = v sobre un Record solo se admite como sentencia"); return -1; }
    if (n.kind == NodeKind.AssignmentExpression || n.kind == NodeKind.CompoundAssignmentExpression) return this.assignmentPlace(id);
    if (this.chainCall(id)) return this.chainedPlace(id);
    // r["k"] de un Map y o?.x no son places: se guarda el valor en un temporal (estatic_ts#524).
    const step: boolean = n.kind == NodeKind.MemberExpression && genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[bindingChild(n,EdgeRole.Object)]))) == "IteratorResult";
    const loose: boolean = step || this.mapIndex(id) || this.restIndex(id) || this.settledField(id) || this.sizeField(id) || (n.kind == NodeKind.MemberExpression && n.get(AttributeKind.Optional) == "true" && !this.optionalActive.includes(id));
    if (!loose && (n.kind == NodeKind.IdentifierExpression || n.kind == NodeKind.IndexExpression || n.kind == NodeKind.MemberExpression)) {
      const bound: number = this.reference(id);
      if (!(bound >= 0 && ["FunctionDeclaration","ClassDeclaration","UnionDeclaration","EnumDeclaration","builtin","builtin-type"].includes(this.binding.symbols[bound].kind))) return this.rootPlace(id);
    }
    if (n.kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "value!") return this.requiredPlace(id);
    const value: number = this.expression(id); const p: number = this.local(-1,this.valueType(value),false,id); this.emit("store",-1,[value],p,-1,"",id); this.track(p); return p;
  }
  projection(base: number, kind: string, typeId: number, index: number, field: number, id: number): number {
    if (base < 0) return -1;
    const p: number = this.local(-1,typeId,false,id);
    this.result.functions[this.currentFunction].places[p].kind = kind; this.result.functions[this.currentFunction].places[p].base = base;
    this.result.functions[this.currentFunction].places[p].index = index; this.result.functions[this.currentFunction].places[p].field = field; return p;
  }
  shapeConstruct(id: number, typeId: number): number {
    const n = this.node(id); let values: number[] = []; let names: string[] = [];
    if (n.kind == NodeKind.ObjectLiteralExpression && this.result.typeDefinitions[typeId].kind == "Map") {
      // Record<string, V> literal: Map::from([[clave, valor], …]) en orden de escritura.
      const parts: string[] = genericArguments(this.result.types[typeId]); const entry: number = this.typeId("[" + parts[0] + "," + parts[1] + "]",id); let spreads: boolean = false; for (const e of n.edges) if (this.kindOf(e.node) == NodeKind.SpreadElement) spreads = true;
      for (const e of n.edges) if (e.role == EdgeRole.Properties) {
        const property = this.node(e.node);
        if (property.kind == NodeKind.SpreadElement) { values.push(this.convert(this.unshared(this.expression(e.node),e.node),this.typeId("[" + parts[0] + "," + parts[1] + "][]",id),e.node)); names.push("spread"); continue; }
        const keyType: number = this.typeId(parts[0],id); const dynamic: number = bindingChild(property,EdgeRole.Index); let key: number = -1;
        if (dynamic >= 0) key = this.convert(this.expression(dynamic),keyType,e.node);
        else if (numericType(parts[0]) || this.result.typeDefinitions[keyType].kind == "enum") key = this.emit("constant",keyType,[],-1,-1,property.get(AttributeKind.Key),e.node);
        else key = this.convert(this.emit("constant",this.typeId("string",id),[],-1,-1,property.get(AttributeKind.Key),e.node),keyType,e.node);
        const value: number = this.convert(this.expression(bindingChild(property,EdgeRole.Value)),this.typeId(parts[1],id),id);
        const pair: number = this.emit("aggregate",entry,[key,value],-1,-1,"",e.node); this.setNames(["value","value"]); values.push(spreads ? this.unshared(pair,e.node) : pair); names.push("value");
      }
      const entries: number = this.emit("aggregate",this.typeId("[" + parts[0] + "," + parts[1] + "][]",id),values,-1,-1,"",id); this.setNames(names);
      return this.emit("collection",typeId,[entries],-1,-1,"record",id);
    }
    if (n.kind == NodeKind.ArrayLiteralExpression && this.result.typeDefinitions[typeId].kind == "tuple" && this.result.typeDefinitions[typeId].tag == "rest") {
      // #233: los primeros elementos son los fijos; el resto forma el array de la cola.
      const shape = this.result.typeDefinitions[typeId]; const fixedCount: number = shape.arguments.length - 1; const tailType: number = shape.arguments[fixedCount];
      let tail: number[] = []; let tailNames: string[] = []; let position: number = 0;
      for (const e of n.edges) if (e.role == EdgeRole.Elements) {
        if (position < fixedCount) { values.push(this.convert(this.expression(e.node),shape.arguments[position],e.node)); names.push("value"); }
        else { tail.push(this.convert(this.expression(e.node),this.result.typeDefinitions[tailType].arguments[0],e.node)); tailNames.push("value"); }
        position = position + 1;
      }
      values.push(this.emit("aggregate",tailType,tail,-1,-1,"",id)); this.setNames(tailNames); names.push("value");
      const built: number = this.emit("aggregate",typeId,values,-1,-1,"",id); this.setNames(names); return built;
    }
    if (n.kind == NodeKind.ArrayLiteralExpression) {
      let position: number = 0;
      for (const e of n.edges) if (e.role == EdgeRole.Elements) { const spread: boolean = this.kindOf(e.node) == NodeKind.SpreadElement; let value: number = this.expression(e.node); if (this.dynamics && spread && this.isAny(this.valueType(value)) && ["array","fixedArray"].includes(this.result.typeDefinitions[typeId].kind)) value = this.convert(value,this.typeId("("+this.result.types[this.result.typeDefinitions[typeId].arguments[0]]+")[]",e.node),e.node); if (spread) value = this.unshared(value,e.node); const shape = this.result.typeDefinitions[typeId]; if (!spread && shape.arguments.length > 0) value = this.convert(value,shape.arguments[["tuple","pack"].includes(shape.kind) ? position : 0],e.node); values.push(value); names.push(spread ? "spread" : "value"); position = position+1; }
      // #233: los elementos opcionales que faltan al final de una tupla quedan vacíos.
      if (this.result.typeDefinitions[typeId].kind == "tuple") for (let at: number = position; at < this.result.typeDefinitions[typeId].arguments.length; at = at+1) { values.push(this.emit("none",this.result.typeDefinitions[typeId].arguments[at],[],-1,-1,"",id)); names.push("value"); }
      const result: number = this.emit("aggregate",typeId,values,-1,-1,"",id); this.setNames(names); return result;
    }
    // #232: las claves que no son campos fijos van al diccionario #resto.
    let restAt: number = -1; for (let at: number = 0; at < this.result.typeDefinitions[typeId].names.length; at = at+1) if (this.result.typeDefinitions[typeId].names[at] == "#resto") restAt = at;
    if (restAt >= 0) {
      const mapId: number = this.result.typeDefinitions[typeId].fields[restAt]; const parts: string[] = genericArguments(this.result.types[mapId]); const entry: number = this.typeId("[" + parts[0] + "," + parts[1] + "]",id);
      let entries: number[] = []; let entryNames: string[] = [];
      for (const e of n.edges) if (e.role == EdgeRole.Properties) {
        const name: string = this.attributeOf(e.node,AttributeKind.Key); let fixed: boolean = false; for (const field of this.result.typeDefinitions[typeId].names) if (field == name) fixed = true;
        if (fixed) { names.push(name); let value: number = this.expression(this.childOf(e.node,EdgeRole.Value)); for (let field: number = 0; field < this.result.typeDefinitions[typeId].names.length; field = field+1) if (this.result.typeDefinitions[typeId].names[field] == name) value = this.convert(value,this.result.typeDefinitions[typeId].fields[field],e.node); values.push(value); continue; }
        const key: number = this.emit("constant",this.typeId("string",id),[],-1,-1,name,e.node); const value: number = this.convert(this.expression(this.childOf(e.node,EdgeRole.Value)),this.typeId(parts[1],id),id);
        entries.push(this.emit("aggregate",entry,[key,value],-1,-1,"",e.node)); this.setNames(["value","value"]); entryNames.push("value");
      }
      const list: number = this.emit("aggregate",this.typeId("[" + parts[0] + "," + parts[1] + "][]",id),entries,-1,-1,"",id); this.setNames(entryNames);
      values.push(this.emit("collection",mapId,[list],-1,-1,"",id)); names.push("#resto");
      const built: number = this.emit("record",typeId,values,-1,-1,this.result.typeDefinitions[typeId].tag,id); this.setNames(names); return built;
    }
    // #409: { ...origen, campo: v }: cada campo sale del último que lo aporta (propiedad o spread).
    let hasSpread: boolean = false; for (const e of n.edges) if (e.role == EdgeRole.Properties && this.kindOf(e.node) == NodeKind.SpreadElement) hasSpread = true;
    if (hasSpread) {
      const shape = this.result.typeDefinitions[typeId]; let providers: number[] = []; let looseFields: number[] = []; let looseNodes: number[] = []; for (const field of shape.names) providers.push(-1);
      let nodes: number[] = []; let evaluated: number[] = [];
      for (const e of n.edges) if (e.role == EdgeRole.Properties) {
        if (this.kindOf(e.node) == NodeKind.SpreadElement) {
          const source: number = this.childOf(e.node,EdgeRole.Expression); let p: number = this.materialize(source);
          while (p >= 0 && ["ref","constRef","ptr","constPtr","readonly","rc","constRc"].includes(this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId].kind)) p = this.projection(p,"deref",this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId].arguments[0],-1,-1,id);
          nodes.push(e.node); evaluated.push(p);
          const sourceShape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId];
          for (let f: number = 0; f < shape.names.length; f = f+1) for (const name of sourceShape.names) if (name == shape.names[f]) {
            // Un campo opcional que falta deja el que hubiera: se prueban de último a primero.
            if (this.spreadOptional(source,name)) { looseFields.push(f); looseNodes.push(nodes.length-1); } else providers[f] = nodes.length-1;
          }
        } else {
          nodes.push(e.node); evaluated.push(this.expression(this.childOf(e.node,EdgeRole.Value)));
          for (let f: number = 0; f < shape.names.length; f = f+1) if (shape.names[f] == this.attributeOf(e.node,AttributeKind.Key)) providers[f] = nodes.length-1;
        }
      }
      for (let f: number = 0; f < shape.names.length; f = f+1) {
        const at: number = providers[f]; let value: number = -1;
        let later: number[] = []; for (let k: number = 0; k < looseFields.length; k = k+1) if (looseFields[k] == f && looseNodes[k] > at) later.push(looseNodes[k]);
        if (at < 0 && later.length == 0) continue;
        if (at >= 0 && this.kindOf(nodes[at]) == NodeKind.SpreadElement) { const field: number = this.spreadField(evaluated[at],shape.names[f],nodes[at]); value = this.emit("load",this.result.functions[this.currentFunction].places[field].typeId,[],field,-1,"",nodes[at]); } else if (at >= 0) value = evaluated[at];
        if (later.length > 0) {
          const chosen: number = this.local(-1,shape.fields[f],false,id); this.emit("store",-1,[at >= 0 ? this.convert(value,shape.fields[f],nodes[at]) : this.emit("none",shape.fields[f],[],-1,-1,"",id)],chosen,-1,"",id); this.track(chosen);
          for (const k of later) {
            const field: number = this.spreadField(evaluated[k],shape.names[f],nodes[k]); const yes: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",this.optionalPresent(field,id),[yes,join],id);
            this.block = yes; this.emit("store",-1,[this.convert(this.optionalPayload(field,id),shape.fields[f],nodes[k])],chosen,-1,"",id); this.terminate("jump",-1,[join],id); this.block = join;
          }
          values.push(this.emit("load",shape.fields[f],[],chosen,-1,"",id)); names.push(shape.names[f]); continue;
        }
        values.push(this.convert(value,shape.fields[f],nodes[at])); names.push(shape.names[f]);
      }
      const built: number = this.emit(shape.kind == "variant" ? "variant" : "record",typeId,values,-1,-1,shape.tag,id); this.setNames(names); return built;
    }
    for (const e of n.edges) if (e.role == EdgeRole.Properties) { const name: string = this.attributeOf(e.node,AttributeKind.Key); names.push(name); let value: number = this.expression(this.childOf(e.node,EdgeRole.Value)); for (let field: number = 0; field < this.result.typeDefinitions[typeId].names.length; field = field+1) if (this.result.typeDefinitions[typeId].names[field] == name) value = this.convert(value,this.result.typeDefinitions[typeId].fields[field],e.node); values.push(value); }
    const result: number = this.emit(this.result.typeDefinitions[typeId].kind == "variant" ? "variant" : "record",typeId,values,-1,-1,this.result.typeDefinitions[typeId].tag,id); this.setNames(names); return result;
  }
  // ---- any y unknown (docs/any.md): cada operación es una llamada al runtime con nombre propio, "any.*" ----
  anyId(id: number): number { return this.typeId("any",id); }
  isAny(typeId: number): boolean { return typeId >= 0 && this.result.typeDefinitions[typeId].kind == "any"; }
  dyn(id: number): boolean { return this.dynamics && id >= 0 && dynamicType(memoryValue(this.resolved(this.checked.files[this.module].types[id]))); }
  // Una operación: `text` lleva lo que no es un valor (un nombre, un operador, el sitio para el mensaje).
  anyCall(name: string, typeId: number, operands: number[], text: string, id: number): number { return this.anyRun(name,typeId,operands,text,id,["runtime","opaque"]); }
  anyPure(name: string, typeId: number, operands: number[], text: string, id: number): number { return this.anyRun(name,typeId,operands,text,id,["runtime","read"]); }
  anyRun(name: string, typeId: number, operands: number[], text: string, id: number, effects: string[]): number {
    this.anyFailure(id); const result: number = this.runtime("any."+name,typeId,operands,id,effects); const last: rc<IrInstruction> = this.lastInstruction(); last.text = text; return result;
  }
  anyValue(id: number): number {
    if (this.isUndefined(id)) return this.anyPure("absent",this.anyId(id),[],this.attributeOf(id,AttributeKind.Name),id);
    // Una promesa de una variable pasa al any: en C++ solo hay una.
    if ([NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(this.kindOf(id)) && genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[id]))) == "Promise") return this.toAny(this.emit("move",this.typeId(this.checked.files[this.module].types[id],id),[],this.rootPlace(id),-1,"",id),id);
    return this.toAny(this.readValue(this.expression(id),id),id);
  }
  toAny(value: number, id: number): number { return value < 0 ? this.anyPure("absent",this.anyId(id),[],"undefined",id) : this.convert(value,this.anyId(id),id); }
  // El TypeError que lanzan estas operaciones, si el programa usa excepciones.
  anyFailure(id: number): void {
    if (this.anyReady) return; this.anyReady = true; let failures: boolean = false; for (const item of this.graph.modules) if (item.exceptions) failures = true; if (!failures) return; let own: number = -1; let contract: number = -1;
    for (let sid: number = 0; sid < this.binding.symbols.length; sid = sid+1) { const s = this.binding.symbols[sid]; if (s.module < 0 || !this.graph.prelude.includes(this.graph.modules[s.module].file)) continue; if (s.name == "TypeError" && s.kind == "ClassDeclaration") own = sid; if (s.name == "Error" && s.kind == "InterfaceDeclaration") contract = sid; }
    if (own < 0 || contract < 0) return; const made: number = this.typeId("#"+numberToString(own),id); const wanted: number = this.typeId("#"+numberToString(contract),id); if (this.refs) this.implementation(this.typeId("rc<#"+numberToString(own)+">",id),this.typeId("rc<#"+numberToString(contract)+">",id),id); else this.implementation(made,wanted,id);
    const root: rc<IrSource> = new IrSource("","",this.graph.entry,-1,0,0); const annotation: IrAnnotation = new IrAnnotation(root,root,"anyError",[numberToString(made)]); this.result.annotations.push(annotation);
  }
  whereIs(id: number): string { const source = this.source(id); return source.file.slice(source.file.lastIndexOf("/")+1,source.file.length)+":"+numberToString(this.node(id).start.line); }
  // El tipo visto desde fuera: cambia si alguno guarda una etiqueta donde el otro no.
  sameShape(from: number, to: number, depth: number): boolean {
    if (from == to || depth > 8) return true; const a = this.result.typeDefinitions[from]; const b = this.result.typeDefinitions[to]; if (a.kind == "any" || b.kind == "any") return a.kind == b.kind;
    if (a.kind == "function" && b.kind == "function") {
      if (restPosition(this.result.types[from]) != restPosition(this.result.types[to])) return false; if (a.arguments.length != b.arguments.length) { for (const part of a.arguments.concat(b.arguments)) if (this.isAny(part)) return false; return true; }
      for (let at: number = 0; at < a.arguments.length; at = at+1) if (!this.sameShape(a.arguments[at],b.arguments[at],depth+1)) return false; return true;
    }
    return a.kind != "Promise" || b.kind != "Promise" || this.sameShape(a.arguments[0],b.arguments[0],depth+1);
  }
  dynamicConvert(value: number, typeId: number, id: number): number {
    const from: number = this.valueType(value); const a = this.result.typeDefinitions[from]; const b = this.result.typeDefinitions[typeId];
    if (["ref","constRef","readonly"].includes(a.kind) && a.arguments.length == 1 && (b.kind == "any" || this.isAny(a.arguments[0]))) return this.convert(this.emit("convert",a.arguments[0],[value],-1,-1,"",id),typeId,id);
    if (b.kind == "any") { this.anyReach(from,id); return this.anyPure("from",typeId,[value],"",id); }
    if (a.kind == "any") { if (this.result.types[typeId] == "void" || this.result.types[typeId] == "never") return value; this.anyReach(typeId,id); return this.anyCall("to",typeId,[value],this.whereIs(id),id); }
    if (a.kind == "function" && b.kind == "function" && !this.sameShape(from,typeId,0)) return this.convert(this.convert(value,this.anyId(id),id),typeId,id);
    if (a.kind == "function" && b.kind == "sum" && !b.arguments.includes(from)) for (const part of b.arguments) if (this.result.typeDefinitions[part].kind == "function") return this.convert(this.convert(value,part,id),typeId,id);
    if (a.kind == "Promise" && b.kind == "Promise" && !this.sameShape(from,typeId,0)) { this.anyReach(from,id); this.anyReach(typeId,id); return this.anyCall("promise",typeId,[value],this.whereIs(id),id); }
    return -1;
  }
  // Tipos que entran o salen de un any, con lo que llevan dentro: sus interfaces tienen que aceptar cualquier objeto que las cumpla.
  anyReach(typeId: number, id: number): void {
    if (typeId < 0 || this.anyTypes.has(typeId)) return; this.anyTypes.add(typeId); const shape = this.result.typeDefinitions[typeId];
    for (const part of shape.arguments) this.anyReach(part,id); for (const part of shape.fields) this.anyReach(part,id);
    if (["interface","intersection"].includes(shape.kind)) this.anyInterfaces.push(typeId);
  }
  // Cada clase del programa que cumple una de esas interfaces vale como ella, y los métodos que se llaman por su nombre se preparan.
  anyPairs(id: number): void {
    if (!this.typeIndex.has("any")) return;
    // x.total con un get total() { … }: el accesor se pide con su nombre.
    if (!this.anySeen.has("accessors")) { this.anySeen.add("accessors"); for (const symbol of this.binding.symbols) if (symbol.kind == "ClassMethod" && (symbol.name.startsWith("get ") || symbol.name.startsWith("set "))) this.anyNames.add(symbol.name); }
    const count: number = this.result.typeDefinitions.length;
    for (let i: number = 0; i < this.anyInterfaces.length; i = i+1) {
      const to: number = this.anyInterfaces[i]; const wanted = this.result.typeDefinitions[to]; if (this.refs && wanted.methods.length == 0 && !wanted.variants.includes(to)) this.result.typeDefinitions[to].variants.push(to);
      for (let from: number = 0; from < count; from = from+1) if (from != to && ["record","interface"].includes(this.result.typeDefinitions[from].kind) && this.result.typeDefinitions[from].tag != "abstract") {
        const key: string = numberToString(from)+">"+numberToString(to); if (this.anySeen.has(key)) continue; this.anySeen.add(key); let fits: boolean = !this.result.typeDefinitions[from].resource;
        for (const name of wanted.names) if (!this.result.typeDefinitions[from].names.includes(name) && this.result.typeDefinitions[wanted.fields[irNameIndex(wanted.names,name)]].kind != "Optional") fits = false;
        if (fits && irAssignable(this.result,from,to,0)) this.eventPair(from,to,id);
      }
    }
    for (let from: number = 0; from < count; from = from+1) if (this.result.typeDefinitions[from].kind == "record" && this.result.typeDefinitions[from].tag != "abstract" && !this.result.typeDefinitions[from].resource) for (const name of this.anyNames) this.anyMethod(from,name,id);
  }
  anyMethod(from: number, name: string, id: number): void {
    const key: string = numberToString(from)+"."+name; if (this.anySeen.has(key)) return; this.anySeen.add(key); const nominal: number = canonicalSymbol(this.result.types[from]); if (nominal < 0 || this.binding.symbols[nominal].kind != "ClassDeclaration") return;
    const member: number = this.memberFor(this.result.types[from],name); if (member < 0) return; const method = this.binding.symbols[member]; const declaration = this.graph.modules[method.module].cached.result.ast.nodes[method.node];
    if (declaration.get(AttributeKind.IsStatic) == "true" || declaration.get(AttributeKind.Abstract) == "true" || declaration.get(AttributeKind.Access) == "private") return; for (const e of declaration.edges) if (e.role == EdgeRole.TypeParameters) return;
    const holder: string = this.tree.owner(this.result.types[from],method.module,method.node); const signature: number = this.typeId(this.memberType(holder,member),id); const callee: number = this.ensureFunction(method.module,method.node,this.result.types[signature],holder,false);
    for (const part of this.result.typeDefinitions[signature].arguments) if (this.result.types[part] != "void") this.anyReach(part,id); this.result.dispatches.push(new IrDispatch(this.anyId(id),from,name,signature,callee));
  }
  // El texto de `a.b.c`, para «a.b.c is not a function».
  shownCallee(id: number): string {
    const n = this.node(id); if (n.kind == NodeKind.AsExpression) return this.shownCallee(bindingChild(n,EdgeRole.Expression)); if (n.kind == NodeKind.IdentifierExpression) return n.get(AttributeKind.Name); if (n.kind == NodeKind.MemberExpression) return this.shownCallee(bindingChild(n,EdgeRole.Object))+"."+n.get(AttributeKind.Member);
    if (n.kind == NodeKind.CallExpression) return n.get(AttributeKind.Callee)+"(...)"; if (n.kind == NodeKind.MemberCallExpression) return this.shownCallee(bindingChild(n,EdgeRole.Object))+"."+n.get(AttributeKind.Method)+"(...)"; if (n.kind == NodeKind.IndexExpression) return this.shownCallee(bindingChild(n,EdgeRole.Object))+"[...]"; return "(intermediate value)";
  }
  anyArguments(id: number): number[] { let values: number[] = []; for (const e of this.node(id).edges) if (e.role == EdgeRole.Args) values.push(this.kindOf(e.node) == NodeKind.SpreadElement ? this.toAny(this.expression(this.childOf(e.node,EdgeRole.Expression)),e.node) : this.anyValue(e.node)); return values; }
  spreadShape(id: number, role: EdgeRole): string { let shape: string = ""; for (const e of this.node(id).edges) if (e.role == role) shape = shape+(this.kindOf(e.node) == NodeKind.SpreadElement ? "s" : "v"); return shape; }
  // Con un ...x entre los argumentos, van todos en una lista.
  anySend(name: string, first: number, text: string, id: number): number {
    const values: number[] = this.anyArguments(id); const shape: string = this.spreadShape(id,EdgeRole.Args);
    if (shape.includes("s")) return this.anyCall(name+"All",this.anyId(id),[first,this.anyCall("array",this.anyId(id),values,shape,id)],text,id); return this.anyCall(name,this.anyId(id),[first].concat(values),text,id);
  }
  // o?.a.b: si o no está, toda la cadena es undefined. El acceso de más afuera abre la salida.
  chainRoot(id: number): boolean {
    let at: number = id; while ([NodeKind.MemberExpression,NodeKind.MemberCallExpression,NodeKind.IndexExpression].includes(this.kindOf(at)) || (this.kindOf(at) == NodeKind.CallExpression && this.attributeOf(at,AttributeKind.Callee) == "")) { if (this.attributeOf(at,AttributeKind.Optional) == "true") return true; at = this.childOf(at,this.kindOf(at) == NodeKind.CallExpression ? EdgeRole.Expression : EdgeRole.Object); }
    return false;
  }
  anyChain(id: number): number {
    if (this.anyExits.length > 0 && this.anyLinks.includes(id)) return this.anyAccess(id); if (!this.chainRoot(id)) return this.anyAccess(id);
    const result: number = this.local(-1,this.anyId(id),false,id); this.track(result); const join: number = this.newBlock(id); this.anyExits.push(join); this.anyResults.push(result); const value: number = this.anyAccess(id);
    this.emit("store",-1,[this.toAny(value,id)],result,-1,"",id); this.terminate("jump",-1,[join],id); this.anyExits.pop(); this.anyResults.pop(); this.block = join; return this.emit("load",this.anyId(id),[],result,-1,"",id);
  }
  // El objeto de un acceso; con ?., sale de la cadena si no está.
  anyObject(node: number, optional: boolean, id: number): number {
    this.anyLinks.push(node); let value: number = this.anyValue(node); this.anyLinks.pop(); if (!optional) return value;
    const held: number = this.local(-1,this.anyId(id),false,id); this.emit("store",-1,[value],held,-1,"",id); this.track(held); value = this.emit("load",this.anyId(id),[],held,-1,"",id); const yes: number = this.newBlock(id); const no: number = this.newBlock(id);
    this.terminate("branch",this.anyPure("is",this.typeId("boolean",id),[value],"nullish",id),[no,yes],id); this.block = no; this.emit("store",-1,[this.anyPure("absent",this.anyId(id),[],"undefined",id)],this.anyResults[this.anyResults.length-1],-1,"",id); this.terminate("jump",-1,[this.anyExits[this.anyExits.length-1]],id);
    this.block = yes; return this.emit("load",this.anyId(id),[],held,-1,"",id);
  }
  anyAccess(id: number): number {
    const n = this.node(id); const optional: boolean = n.get(AttributeKind.Optional) == "true"; const any: number = this.anyId(id);
    if (n.kind == NodeKind.CallExpression) { const callee: number = this.childOf(id,EdgeRole.Expression); return this.anySend("call",this.anyObject(callee,optional,id),this.shownCallee(callee),id); }
    const object: number = this.childOf(id,EdgeRole.Object); const holder: number = this.anyObject(object,optional,id);
    if (n.kind == NodeKind.IndexExpression) return this.anyCall("index",any,[holder,this.anyValue(this.childOf(id,EdgeRole.Index))],"",id);
    if (n.kind == NodeKind.MemberExpression) { this.anyNames.add(n.get(AttributeKind.Member)); return this.anyCall("get",any,[holder],n.get(AttributeKind.Member),id); }
    // m?.[i] llega como una llamada.
    if (n.get(AttributeKind.Form) == "index") return this.anyCall("index",any,[holder,this.anyValue(this.childOf(id,EdgeRole.Args))],"",id);
    const name: string = n.get(AttributeKind.Method); this.anyNames.add(name); return this.anySend("method",holder,name+" "+this.shownCallee(object)+"."+name,id);
  }
  anyList(id: number): number { let values: number[] = []; for (const e of this.node(id).edges) if (e.role == EdgeRole.Elements) values.push(this.kindOf(e.node) == NodeKind.SpreadElement ? this.toAny(this.expression(this.childOf(e.node,EdgeRole.Expression)),e.node) : this.anyValue(e.node)); return this.anyCall("array",this.anyId(id),values,this.spreadShape(id,EdgeRole.Elements),id); }
  anyDictionary(id: number): number {
    const made: number = this.anyBuild(id); const taken: string = this.attributeOf(id,AttributeKind.Pattern); if (taken == "") return made; const kept: number = this.keepAny(made,id);
    for (const key of taken.split(",")) this.anyCall("delete",this.typeId("void",id),[this.emit("load",this.anyId(id),[],kept,-1,"",id),this.toAny(this.emit("constant",this.typeId("string",id),[],-1,-1,key,id),id)],"",id); return this.emit("load",this.anyId(id),[],kept,-1,"",id);
  }
  anyBuild(id: number): number {
    let values: number[] = []; let names: string[] = []; const keyed: number = this.local(-1,this.anyId(id),false,id); this.track(keyed); let started: boolean = false;
    for (const e of this.node(id).edges) if (e.role == EdgeRole.Properties) {
      const computed: number = this.childOf(e.node,EdgeRole.Index);
      if (computed >= 0) {
        if (!started) { this.emit("store",-1,[this.anyRecord(values,names,id)],keyed,-1,"",id); started = true; values = []; names = []; }
        const key: number = this.anyValue(computed); this.anyCall("put",this.typeId("void",id),[this.emit("load",this.anyId(id),[],keyed,-1,"",id),key,this.anyValue(this.childOf(e.node,EdgeRole.Value))],"",e.node); continue;
      }
      const spread: boolean = this.kindOf(e.node) == NodeKind.SpreadElement; const value: number = spread ? this.toAny(this.expression(this.childOf(e.node,EdgeRole.Expression)),e.node) : this.anyValue(this.childOf(e.node,EdgeRole.Value)); const name: string = spread ? "..." : this.attributeOf(e.node,AttributeKind.Key);
      if (!started) { values.push(value); names.push(name); continue; }
      const holder: number = this.emit("load",this.anyId(id),[],keyed,-1,"",id); if (spread) this.anyCall("spread",this.typeId("void",id),[holder,value],"",e.node); else this.anyCall("set",this.typeId("void",id),[holder,value],name,e.node);
    }
    return started ? this.emit("load",this.anyId(id),[],keyed,-1,"",id) : this.anyRecord(values,names,id);
  }
  anyRecord(values: number[], names: string[], id: number): number { const result: number = this.anyCall("object",this.anyId(id),values,"",id); this.setNames(names); return result; }
  // ¿Hay algún valor dinámico en esta operación o en lo que recibe? Un programa que no los usa no nombra el tipo.
  touchesAny(id: number, depth: number): boolean {
    if (this.dyn(id)) return true; const symbol: number = [NodeKind.IdentifierExpression,NodeKind.CallExpression].includes(this.kindOf(id)) ? this.reference(id) : -1; if (symbol >= 0 && dynamicType(this.resolved(this.checked.symbolTypes[symbol]))) return true; if (depth == 0) return false;
    for (const e of this.node(id).edges) if (this.touchesAny(e.node,depth-1)) return true; return this.kindOf(id) == NodeKind.MemberCallExpression && this.checked.files[this.module].receivers[id] == "Console" && this.spreadShape(id,EdgeRole.Args).includes("s");
  }
  // Expresiones con un valor dinámico; -2 si no es una de ellas (se baja como siempre).
  dynamicLower(id: number, typeId: number): number {
    if (!this.touchesAny(id,2)) return -2; const n = this.node(id); const kind: NodeKind = n.kind; const any: number = this.anyId(id); const flag: number = this.typeId("boolean",id);
    if ([NodeKind.MemberExpression,NodeKind.MemberCallExpression,NodeKind.IndexExpression].includes(kind)) {
      const object: number = this.childOf(id,EdgeRole.Object); if (this.reference(id) >= 0) return -2; const receiver: string = this.checked.files[this.module].receivers[id];
      if (receiver == "Console" && kind == NodeKind.MemberCallExpression && this.spreadShape(id,EdgeRole.Args).includes("s")) return this.anyCall("print",typeId,[this.anyCall("array",any,this.anyArguments(id),this.spreadShape(id,EdgeRole.Args),id)],"console."+n.get(AttributeKind.Method),id);
      if (kind == NodeKind.MemberCallExpression && (receiver == "!Array" || receiver == "!Object" || receiver == "!Promise")) return this.dynamicStatic(id,receiver,typeId); if (kind == NodeKind.MemberCallExpression && receiver == "!JSON") return -2;
      // [1, 2].map((x): any => …), xs.reduce(…) con un resultado dinámico: el array, visto como any, lo hace.
      const plain: string = memoryValue(this.resolved(receiver)); const listed: boolean = kind == NodeKind.MemberCallExpression && this.isAny(typeId) && this.checked.files[this.module].members[id] < 0 && functionClose(plain) < 0 && (plain.endsWith("[]") || semanticTuple(plain));
      if (!this.dyn(object) && !listed) return -2; const value: number = this.anyChain(id); return this.result.types[typeId] == "void" ? -1 : this.convert(value,typeId,id);
    }
    if (kind == NodeKind.CallExpression) {
      if (n.get(AttributeKind.Callee) == "") { if (!this.dyn(this.childOf(id,EdgeRole.Expression))) return -2; const value: number = this.anyChain(id); return this.result.types[typeId] == "void" ? -1 : this.convert(value,typeId,id); }
      const symbol: number = this.reference(id); if (symbol < 0 || this.checked.files[this.module].selected[id] >= 0 || this.binding.symbols[symbol].module < 0 || this.checked.files[this.module].signatures[id] != "") return -2; const p: number = this.anyPlace(this.place(symbol,id),id); if (p < 0) return -2;
      const value: number = this.anySend("call",this.emit("load",any,[],p,-1,"",id),n.get(AttributeKind.Callee),id); return this.result.types[typeId] == "void" ? -1 : this.convert(value,typeId,id);
    }
    if (kind == NodeKind.ArrayLiteralExpression && this.isAny(typeId)) return this.anyList(id); if (kind == NodeKind.ObjectLiteralExpression && this.isAny(typeId)) return this.anyDictionary(id);
    if (kind == NodeKind.NewExpression && this.isAny(typeId)) { const from: number = this.childOf(id,EdgeRole.Args); return this.anyCall(genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[id]))) == "Set" ? "newSet" : "newMap",any,[from < 0 ? this.toAny(-1,id) : this.anyValue(from)],"",id); }
    if (kind == NodeKind.SpreadElement && this.dyn(this.childOf(id,EdgeRole.Expression))) return this.convert(this.toAny(this.expression(this.childOf(id,EdgeRole.Expression)),id),typeId,id);
    if (kind == NodeKind.UnaryExpression) {
      const op: string = n.get(AttributeKind.Operator); const operand: number = this.childOf(id,EdgeRole.Operand); if (op == "typeof" && !this.dyn(operand) && this.kindOf(operand) == NodeKind.IdentifierExpression && this.reference(operand) >= 0 && this.binding.symbols[this.reference(operand)].module >= 0 && localValue(this.binding.symbols[this.reference(operand)].kind)) { const held: number = this.anyPlace(this.place(this.reference(operand),operand),id); if (held >= 0) return this.anyPure("typeof",typeId,[this.emit("load",any,[],held,-1,"",id)],"",id); }
      if (!["typeof","-","+","~","value!"].includes(op) || !this.dyn(operand)) return -2; const value: number = this.anyValue(operand);
      return op == "value!" ? this.convert(value,typeId,id) : op == "typeof" ? this.anyPure("typeof",typeId,[value],"",id) : this.convert(this.anyCall("unary",any,[value],op,id),typeId,id);
    }
    if (kind == NodeKind.TemplateLiteralExpression) return -2;
    if (kind == NodeKind.UpdateExpression) return this.dyn(this.childOf(id,EdgeRole.Target)) || this.dyn(this.childOf(this.childOf(id,EdgeRole.Target),EdgeRole.Object)) ? this.anyUpdate(id,typeId) : -2;
    if (kind != NodeKind.BinaryExpression) return -2; const op: string = n.get(AttributeKind.Operator); const left: number = this.childOf(id,EdgeRole.Left); const right: number = this.childOf(id,EdgeRole.Right); if (op == "&&" || op == "||") return -2;
    if (op == "??") {
      if (!this.dyn(left)) return -2; const result: number = this.local(-1,typeId,false,id); this.track(result); const held: number = this.local(-1,any,false,id); this.emit("store",-1,[this.anyValue(left)],held,-1,"",id); this.track(held); const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id);
      this.terminate("branch",this.anyPure("is",flag,[this.emit("load",any,[],held,-1,"",id)],"nullish",id),[no,yes],id); this.block = yes; this.emit("store",-1,[this.convert(this.emit("load",any,[],held,-1,"",id),typeId,id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
      this.block = no; this.emit("store",-1,[this.isAny(typeId) ? this.anyValue(right) : this.convert(this.expression(right),typeId,id)],result,-1,"",id); if (this.open()) this.terminate("jump",-1,[join],id); this.block = join; return this.emit("load",typeId,[],result,-1,"",id);
    }
    if (op == "in" && this.dyn(right)) { const key: number = this.anyValue(left); this.anyNames.add(this.attributeOf(left,AttributeKind.Value)); return this.anyCall("has",flag,[key,this.anyValue(right)],"",id); }
    if (op == "instanceof") {
      if (!this.dyn(left)) return -2; const value: number = this.anyValue(left); const target: string = this.resolved(this.checked.files[this.module].types[right]); const name: string = target.slice(6,target.length); const plain: string = memoryValue(name); const nominal: number = canonicalSymbol(plain);
      const known: string = plain == "$obj" ? "object" : plain.endsWith("[]") ? "array" : genericBase(plain) == "Map" ? "map" : genericBase(plain) == "Set" ? "set" : nominal >= 0 && this.binding.symbols[nominal].kind == "InterfaceDeclaration" && this.binding.symbols[nominal].name == "Error" ? "error" : ""; if (known != "") return this.anyPure("is",flag,[value],known,id);
      const wanted: number = this.typeId(this.refs && !name.startsWith("rc<") ? "rc<"+name+">" : name,id); this.anyReach(wanted,id); const result: number = this.anyPure("instance",flag,[value],"",id); this.lastInstruction().signature = wanted; return result;
    }
    if (!this.dyn(left) && !this.dyn(right)) return -2;
    if (["==","!="].includes(op) && this.isUndefined(left) != this.isUndefined(right)) {
      const empty: number = this.isUndefined(left) ? left : right; const value: number = this.anyValue(empty == left ? right : left); const same: number = this.anyPure("is",flag,[value],n.get(AttributeKind.Form) == "loose" ? "nullish" : this.attributeOf(empty,AttributeKind.Name),id); return op == "==" ? same : this.emit("unary",flag,[same],-1,-1,"!",id);
    }
    const a: number = this.anyValue(left); const b: number = this.anyValue(right); return this.anyBinary(n.get(AttributeKind.Form) == "loose" && ["==","!="].includes(op) ? op+"~" : op,a,b,typeId,id);
  }
  anyBinary(op: string, a: number, b: number, typeId: number, id: number): number {
    if (["==","!=","===","!==","==~","!=~","<",">","<=",">="].includes(op)) return this.convert(this.anyCall("test",this.typeId("boolean",id),[a,b],op,id),typeId,id); return this.convert(this.anyCall("binary",this.anyId(id),[a,b],op,id),typeId,id);
  }
  // Array.isArray(x), Array.from(x), Object.keys(x)… con x dinámico.
  dynamicStatic(id: number, receiver: string, typeId: number): number {
    let args: number[] = []; let loose: boolean = this.isAny(typeId); for (const e of this.node(id).edges) if (e.role == EdgeRole.Args) { args.push(e.node); if (this.dyn(e.node)) loose = true; } if (!loose || args.length == 0) return -2; const name: string = this.attributeOf(id,AttributeKind.Method); const any: number = this.anyId(id);
    if (receiver == "!Promise") return ["all","race","any","allSettled","resolve"].includes(name) && this.dyn(args[0]) ? this.convert(this.anyCall(name == "resolve" ? "await" : name,this.typeId("Promise<any>",id),[this.anyValue(args[0])],"",id),typeId,id) : -2;
    if (receiver == "!Array") {
      if (name == "isArray") return this.anyPure("is",typeId,[this.anyValue(args[0])],"array",id);
      let values: number[] = []; for (const arg of args) values.push(this.anyValue(arg)); if (name == "of") return this.convert(this.anyCall("array",any,values,this.spreadShape(id,EdgeRole.Args),id),typeId,id); const list: number = this.anyCall("array",any,[values[0]],"s",id); if (values.length < 2) return this.convert(list,typeId,id);
      return this.convert(this.anyCall("method",any,[list,values[1]],"map map",id),typeId,id);
    }
    if (["keys","values","entries","fromEntries","freeze","assign"].includes(name)) return this.convert(this.anySend("static",this.anyValue(args[0]),name,id),typeId,id); return -2;
  }
  // El sitio de una variable dinámica, sin el préstamo por el que se llegue a ella; -1 si no lo es.
  anyPlace(p: number, id: number): number {
    let at: number = p; while (at >= 0 && ["ref","constRef"].includes(this.result.typeDefinitions[this.result.functions[this.currentFunction].places[at].typeId].kind)) at = this.projection(at,"deref",this.result.typeDefinitions[this.result.functions[this.currentFunction].places[at].typeId].arguments[0],-1,-1,id);
    return at >= 0 && this.isAny(this.result.functions[this.currentFunction].places[at].typeId) ? at : -1;
  }
  // parseInt(x), Math.floor(x), "a".includes(x) con x un any: JavaScript convierte, no comprueba.
  looseArgument(id: number, formal: string): number {
    if (!this.dyn(id) || (formal != "number" && formal != "string")) return -1; const kept: string = this.checked.files[this.module].conversions[id]; this.checked.files[this.module].conversions[id] = ""; const value: number = this.anyValue(id); this.checked.files[this.module].conversions[id] = kept;
    return this.anyCall(formal == "string" ? "text" : "number",this.typeId(formal,id),[value],"",id);
  }
  keepAny(value: number, id: number): number { const p: number = this.local(-1,this.valueType(value),false,id); this.emit("store",-1,[value],p,-1,"",id); this.track(p); return p; }
  // x.campo = v y x[k] op= v. -2 si el objeto no es dinámico; si no, un sitio con el valor asignado.
  anyAssignment(id: number): number {
    const n = this.node(id); const target: number = this.childOf(id,EdgeRole.Target); const kind: NodeKind = this.kindOf(target); if ((kind != NodeKind.MemberExpression && kind != NodeKind.IndexExpression) || this.reference(target) >= 0 || !this.dyn(this.childOf(target,EdgeRole.Object))) return -2;
    const any: number = this.anyId(id); const holder: number = this.keepAny(this.anyValue(this.childOf(target,EdgeRole.Object)),id); const indexed: boolean = kind == NodeKind.IndexExpression; const key: number = indexed ? this.keepAny(this.anyValue(this.childOf(target,EdgeRole.Index)),id) : -1; const name: string = this.attributeOf(target,AttributeKind.Member);
    let value: number = -1; if (n.kind == NodeKind.CompoundAssignmentExpression) { const op: string = n.get(AttributeKind.Operator); const before: number = this.anyRead(holder,key,name,id); value = this.anyBinary(op.slice(0,op.length-1),before,this.anyValue(this.childOf(id,EdgeRole.Value)),any,id); } else value = this.anyValue(this.childOf(id,EdgeRole.Value));
    const kept: number = this.keepAny(value,id); this.anyWrite(holder,key,name,this.emit("load",any,[],kept,-1,"",id),id); const wanted: number = this.typeId(this.checked.files[this.module].types[id],id); return this.isAny(wanted) ? kept : this.keepAny(this.convert(this.emit("load",any,[],kept,-1,"",id),wanted,id),id);
  }
  anyRead(holder: number, key: number, name: string, id: number): number { const any: number = this.anyId(id); const object: number = this.emit("load",any,[],holder,-1,"",id); return key >= 0 ? this.anyCall("index",any,[object,this.emit("load",any,[],key,-1,"",id)],"",id) : this.anyCall("get",any,[object],name,id); }
  anyWrite(holder: number, key: number, name: string, value: number, id: number): void { const any: number = this.anyId(id); const object: number = this.emit("load",any,[],holder,-1,"",id); if (key >= 0) this.anyCall("put",this.typeId("void",id),[object,this.emit("load",any,[],key,-1,"",id),value],"",id); else this.anyCall("set",this.typeId("void",id),[object,value],name,id); }
  anyUpdate(id: number, typeId: number): number {
    const n = this.node(id); const target: number = this.childOf(id,EdgeRole.Target); const any: number = this.anyId(id); let holder: number = -1; let key: number = -1; let p: number = -1; const name: string = this.attributeOf(target,AttributeKind.Member);
    if (this.kindOf(target) == NodeKind.IdentifierExpression || !this.dyn(this.childOf(target,EdgeRole.Object))) p = this.anyPlace(this.kindOf(target) == NodeKind.IdentifierExpression ? this.place(this.reference(target),target) : this.rootPlace(target),id); else { holder = this.keepAny(this.anyValue(this.childOf(target,EdgeRole.Object)),id); if (this.kindOf(target) == NodeKind.IndexExpression) key = this.keepAny(this.anyValue(this.childOf(target,EdgeRole.Index)),id); }
    if (p < 0 && holder < 0) { this.fail(id,"Destino de "+n.get(AttributeKind.Operator)); return -1; }
    const before: number = this.keepAny(this.anyCall("unary",any,[p >= 0 ? this.emit("load",any,[],p,-1,"",id) : this.anyRead(holder,key,name,id)],"n",id),id); const after: number = this.keepAny(this.anyCall("unary",any,[this.emit("load",any,[],before,-1,"",id)],n.get(AttributeKind.Operator),id),id);
    if (p >= 0) this.emit("store",-1,[this.emit("load",any,[],after,-1,"",id)],p,-1,"",id); else this.anyWrite(holder,key,name,this.emit("load",any,[],after,-1,"",id),id); return this.convert(this.emit("load",any,[],n.get(AttributeKind.Prefix) == "true" ? after : before,-1,"",id),typeId,id);
  }
  // const { a, b = 1 } = x, const [p, q] = x.
  anyDestructuring(id: number): void {
    const any: number = this.anyId(id); let first: string = ""; for (const e of this.node(id).edges) if (first == "" && e.role == EdgeRole.ArrayBindings) first = "[]"; else if (first == "" && e.role == EdgeRole.ObjectBindings) first = this.attributeOf(e.node,AttributeKind.Property);
    const input: number = this.keepAny(this.anyCall("destructure",any,[this.anyValue(this.childOf(id,EdgeRole.Initializer))],first+" "+this.shownCallee(this.childOf(id,EdgeRole.Initializer)),id),id); let position: number = 0;
    for (const e of this.node(id).edges) if (e.role == EdgeRole.ArrayBindings || e.role == EdgeRole.ObjectBindings) {
      const item = this.node(e.node); const symbol: number = this.binding.files[this.module].declarations[e.node]; const expected: number = this.typeId(this.checked.files[this.module].types[e.node],e.node); const target: number = this.globalSymbols.includes(symbol) ? this.place(symbol,e.node) : this.variable(symbol,expected,e.node); const fallback: number = this.childOf(e.node,EdgeRole.DefaultValue);
      const object: number = this.emit("load",any,[],input,-1,"",id); this.anyNames.add(item.get(AttributeKind.Property)); const found: number = e.role == EdgeRole.ArrayBindings ? this.anyCall("index",any,[object,this.toAny(this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(position),e.node),id)],"",e.node) : this.anyCall("get",any,[object],item.get(AttributeKind.Property),e.node);
      if (fallback < 0) this.emit("store",-1,[this.convert(found,expected,e.node)],target,-1,"",e.node);
      else {
        const held: number = this.keepAny(found,id); const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",this.anyPure("is",this.typeId("boolean",id),[this.emit("load",any,[],held,-1,"",id)],"undefined",id),[yes,no],id);
        this.block = yes; this.emit("store",-1,[this.isAny(expected) ? this.anyValue(fallback) : this.convert(this.expression(fallback),expected,e.node)],target,-1,"",e.node); this.terminate("jump",-1,[join],id); this.block = no; this.emit("store",-1,[this.convert(this.emit("load",any,[],held,-1,"",id),expected,e.node)],target,-1,"",e.node); this.terminate("jump",-1,[join],id); this.block = join;
      }
      if (!this.globalSymbols.includes(symbol)) this.track(target); position = position+1;
    }
  }
  anyIteration(id: number, source: number): void {
    const n = this.node(id); const any: number = this.anyId(id); const binding: number = this.childOf(id,EdgeRole.Binding); const bindingType: number = this.typeId(this.checked.files[this.module].types[binding],binding); const awaited: boolean = n.get(AttributeKind.Await) == "true";
    const cursor: number = this.keepAny(this.anyCall("iterate",any,[this.anyValue(source)],n.kind == NodeKind.ForInStatement ? "in" : [NodeKind.IdentifierExpression,NodeKind.MemberExpression].includes(this.kindOf(source)) ? "of "+this.shownCallee(source) : "of ",id),id); const target: number = this.local(this.binding.files[this.module].declarations[binding],bindingType,false,binding);
    const test: number = this.newBlock(id); const body: number = this.newBlock(id); const end: number = this.newBlock(id); this.terminate("jump",-1,[test],id); this.block = test; this.terminate("branch",this.anyCall("step",this.typeId("boolean",id),[this.emit("load",any,[],cursor,-1,"",id)],"",id),[body,end],id);
    this.block = body; let value: number = this.anyPure("current",any,[this.emit("load",any,[],cursor,-1,"",id)],"",id); if (awaited) value = this.suspendTask(id,this.anyCall("await",this.typeId("Promise<any>",id),[value],"",id),any);
    this.freshCell(target,"",id); this.emit("store",-1,[this.convert(value,bindingType,id)],target,-1,"",id); this.cleanupScopes.push(new IrCleanupScope()); this.track(target); this.breakTargets.push(end); this.continueTargets.push(test); this.breakDepths.push(this.cleanupScopes.length-1); this.continueDepths.push(this.cleanupScopes.length-1);
    this.statement(this.childOf(id,EdgeRole.Body)); if (this.open()) { this.cleanup(this.cleanupScopes.length-1,id); this.terminate("jump",-1,[test],id); } this.cleanupScopes.pop(); this.breakTargets.pop(); this.continueTargets.pop(); this.breakDepths.pop(); this.continueDepths.pop(); this.block = end;
  }
  // ¿Está el campo declarado como opcional (b?: T) en el tipo del origen de un spread?
  spreadOptional(source: number, name: string): boolean {
    const owner: number = canonicalSymbol(memoryValue(this.resolved(this.checked.files[this.module].types[source]))); if (owner < 0 || this.binding.symbols[owner].module < 0 || this.binding.symbols[owner].node < 0) return false;
    const nodes = this.graph.modules[this.binding.symbols[owner].module].cached.result.ast.nodes;
    for (const edge of nodes[this.binding.symbols[owner].node].edges) if (edge.role == EdgeRole.Fields && nodes[edge.node].get(AttributeKind.Name) == name) return nodes[edge.node].get(AttributeKind.Optional) == "true"; return false;
  }
  spreadField(place: number, name: string, id: number): number {
    const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place].typeId]; let index: number = -1; for (let k: number = 0; k < shape.names.length; k = k+1) if (shape.names[k] == name) index = k;
    return this.projection(place,"field",shape.fields[index],-1,index,id);
  }
  lastInstruction(): rc<IrInstruction> { const last: number = this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1; return this.result.functions[this.currentFunction].blocks[this.block].instructions[last]; }
  setNames(names: string[]): void { this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].names = names; }
  variantShape(index: number, text: string, id: number): void {
    const parts: string[] = genericArguments(text); const parent: number = this.typeId(parts[0],id); const ownerId: number = canonicalSymbol(parts[0]);
    if (ownerId < 0 || parts.length != 2) { this.fail(id,"Variante sin unión de origen"); return; }
    const owner = this.binding.symbols[ownerId]; const nodeId: number = nativeNumericLiteral(parts[1]).value; const arena = this.graph.modules[owner.module].cached.result.ast.nodes;
    if (nodeId < 0 || nodeId >= arena.length || arena[nodeId].kind != NodeKind.UnionVariant) { this.fail(id,"Identidad de variante inválida"); return; }
    const node = arena[nodeId]; this.result.typeDefinitions[index].arguments = [parent]; this.result.typeDefinitions[index].tag = node.get(AttributeKind.Name);
    const symbol: number = this.binding.files[owner.module].declarations[nodeId]; this.result.typeDefinitions[index].symbolId = this.checked.symbolIds[symbol];
    let from: string[] = []; let to: string[] = genericArguments(parts[0]);
    for (const e of arena[owner.node].edges) if (e.role == EdgeRole.TypeParameters) from.push("@"+numberToString(this.binding.files[owner.module].declarations[e.node]));
    this.result.typeDefinitions[index].names.push("kind"); { const pendingPush = this.typeId("string",id); this.result.typeDefinitions[index].fields.push(pendingPush); }
    const discriminator: number = bindingChild(node,EdgeRole.Discriminator);
    if (discriminator >= 0) {
      const name: string = arena[discriminator].get(AttributeKind.Field); this.result.typeDefinitions[index].discriminator = name; this.result.typeDefinitions[index].discriminatorValue = arena[discriminator].get(AttributeKind.Value); this.result.typeDefinitions[index].discriminatorType = this.typeId(arena[discriminator].get(AttributeKind.LiteralType),id);
      if (name != "kind") { this.result.typeDefinitions[index].names.push(name); this.result.typeDefinitions[index].fields.push(this.result.typeDefinitions[index].discriminatorType); }
    }
    let count: number = 0;
    for (const e of node.edges) if (e.role == EdgeRole.Bindings) {
      const field: number = this.binding.files[owner.module].declarations[e.node]; let input: string = this.checked.symbolTypes[field]; for (let at: number = 0; at < from.length && at < to.length; at = at+1) input = replaceType(input,from[at],to[at]);
      this.result.typeDefinitions[index].names.push(arena[e.node].get(AttributeKind.Name)); { const pendingPush = this.typeId(input,id); this.result.typeDefinitions[index].fields.push(pendingPush); } count = count+1;
    }
    if (count == 0 && node.get(AttributeKind.Payload) != "") {
      let payload: string = functionParams(this.checked.symbolTypes[symbol])[0]; for (let at: number = 0; at < from.length && at < to.length; at = at+1) payload = replaceType(payload,from[at],to[at]);
      this.result.typeDefinitions[index].names.push("value"); { const pendingPush = this.typeId(payload,id); this.result.typeDefinitions[index].fields.push(pendingPush); }
    }
  }
  unionConstructor(id: number, typeId: number): number {
    const n = this.node(id); let values: number[] = []; const signature: string = this.resolved(this.checked.files[this.module].signatures[id]); const parameters: string[] = functionParams(signature); let at: number = 0;
    for (const e of n.edges) if (e.role == EdgeRole.Args) { values.push(this.convert(this.expression(e.node),this.typeId(parameters[at],id),id)); at = at+1; }
    let names: string[] = []; const shape = this.result.typeDefinitions[typeId];
    for (const name of shape.names) if (name != "kind" && name != shape.discriminator) names.push(name);
    if (names.length > 1 && values.length == 1) {
      const input: number = values[0]; const p: number = this.local(-1,this.valueType(input),false,id); this.emit("store",-1,[input],p,-1,"",id); this.track(p); values = [];
      for (let field: number = 0; field < names.length; field = field+1) { const key: number = this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(field),id); const tuple = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId]; const valueType: number = tuple.arguments[field]; const place: number = this.projection(p,"index",valueType,key,-1,id); values.push(this.emit(this.result.typeDefinitions[valueType].resource ? "move" : "load",valueType,[],place,-1,"",id)); }
    }
    const result: number = this.emit("variant",typeId,values,-1,-1,shape.tag,id); this.setNames(names); return result;
  }
  newBlock(id: number): number { { const pendingPush: rc<IrBlock> = new IrBlock(this.source(id)); if (this.tries.length > 0) pendingPush.region = this.tries[this.tries.length-1].region; this.result.functions[this.currentFunction].blocks.push(pendingPush); } return this.result.functions[this.currentFunction].blocks.length-1; }
  open(): boolean { return this.result.functions[this.currentFunction].blocks[this.block].terminator == ""; }
  terminate(op: string, value: number, targets: number[], id: number): void {
    this.split();
    this.result.functions[this.currentFunction].blocks[this.block].terminator = op;
    this.result.functions[this.currentFunction].blocks[this.block].value = value;
    this.result.functions[this.currentFunction].blocks[this.block].targets = targets;
    this.result.functions[this.currentFunction].blocks[this.block].source = this.source(id);
  }
  // Dentro de un try, lo que puede lanzar cierra su bloque con dos salidas: seguir o ir al
  // destino. Se hace al emitir lo siguiente: hay quien completa la última instrucción emitida.
  split(): void {
    if (this.thrower < 0) return; const id: number = this.thrower; this.thrower = -1;
    const next: number = this.newBlock(id); this.terminate("invoke",-1,[next,this.tries[this.tries.length-1].handler],id); this.block = next;
  }
  emit(op: string, typeId: number, operands: number[], place: number, callee: number, text: string, id: number): number {
    this.split(); let value: number = -1;
    if (place >= 0 && this.readOnlyPlaces.length > 0 && (op == "address" || (op == "borrow" && text == "ref") || (op == "store" && this.result.functions[this.currentFunction].places[place].kind != "local"))) {
      let root: number = place; while (root >= 0 && this.result.functions[this.currentFunction].places[root].kind != "local") root = ["ref","ptr","rc"].includes(this.result.typeDefinitions[this.result.functions[this.currentFunction].places[this.result.functions[this.currentFunction].places[root].base].typeId].kind) ? -1 : this.result.functions[this.currentFunction].places[root].base;
      if (root >= 0 && this.readOnlyPlaces.includes(root)) this.fail(id,"No se puede modificar aquí a través de una unión: estrecha antes a una sola alternativa");
    }
    if (typeId >= 0 && this.result.types[typeId] != "void") { value = this.result.functions[this.currentFunction].values.length; this.result.functions[this.currentFunction].values.push(typeId); }
    let instruction: rc<IrInstruction> = new IrInstruction(op,value,typeId,this.source(id));
    const known: number = irOperationIndex(op); if (known >= 0) instruction.effects = irOperations[known].effects;
    instruction.operands = operands; instruction.place = place; instruction.callee = callee; instruction.text = text;
    this.result.functions[this.currentFunction].blocks[this.block].instructions.push(instruction); if (this.tries.length > 0 && throwingOps.includes(op)) this.thrower = id; return value;
  }
  // Abre una región try. Lo que se baje hasta closeTry queda protegido.
  openTry(id: number, finalizer: boolean): rc<IrTryFrame> {
    this.split(); const outer: number = this.tries.length > 0 ? this.tries[this.tries.length-1].region : -1; const handler: number = this.newBlock(id);
    const region: number = this.result.functions[this.currentFunction].tries.length;
    let frame: rc<IrTryFrame> = new IrTryFrame(region,outer,handler,finalizer,this.cleanupScopes.length,this.breakTargets.length,this.continueTargets.length);
    this.tries.push(frame); const entry: number = this.newBlock(id); const first: number = this.newBlock(id); this.result.functions[this.currentFunction].tries.push(new IrTry(outer,entry,handler));
    this.terminate("jump",-1,[entry],id); this.block = entry; this.terminate("invoke",-1,[first,handler],id); this.block = first; return frame;
  }
  // Cierra la región y sigue en su destino, con el error y sin lo que se quedó a medias.
  closeTry(frame: rc<IrTryFrame>, after: number, typeId: number, id: number): number {
    if (this.open()) this.terminate("jump",-1,[after],id); this.tries.pop(); this.block = frame.handler;
    const error: number = this.emit("caught",typeId,[],-1,-1,numberToString(frame.region),id);
    for (let p: number = frame.places.length-1; p >= 0; p = p-1) this.emit("dropRemaining",-1,[],frame.places[p],-1,"",id);
    return error;
  }
  // Un finally se baja una vez por cada forma de salir (normal, error, return, break, continue):
  // así cada salida conserva lo que sabe el verificador, y el código es el que se ejecuta.
  finalizer(last: number): void {
    const start: number = this.symbols.length; this.statement(last); for (let at: number = start; at < this.symbols.length; at = at+1) if (!this.globalSymbols.includes(this.symbols[at])) this.symbols[at] = -1;
  }
  tryStatement(id: number): void {
    const n = this.node(id); const handler: number = bindingChild(n,EdgeRole.Handler); const last: number = bindingChild(n,EdgeRole.Finalizer); const body: number = bindingChild(n,EdgeRole.Body);
    const typeId: number = this.typeId(this.checked.files[this.module].types[id],id);
    if (last < 0) { this.tryCatch(id,body,handler,typeId); return; }
    const normal: number = this.newBlock(id); const after: number = this.newBlock(id); let frame: rc<IrTryFrame> = this.openTry(id,true); if (handler >= 0) this.tryCatch(id,body,handler,typeId); else this.statement(body);
    const error: number = this.closeTry(frame,normal,typeId,id); this.finalizer(last); if (this.open()) this.throwValue(error,id);
    this.block = normal; this.finalizer(last); if (this.open()) this.terminate("jump",-1,[after],id);
    if (frame.returnExit >= 0) {
      this.block = frame.returnExit; this.finalizer(last);
      if (this.open()) { const kept: number = this.result.functions[this.currentFunction].bodyReturns; this.leaveReturn(frame.returned < 0 ? -1 : this.emit(this.result.typeDefinitions[kept].resource ? "move" : "load",kept,[],frame.returned,-1,"",id),id); }
    }
    if (frame.breakExit >= 0) { this.block = frame.breakExit; this.finalizer(last); if (this.open()) this.leaveLoop(true,id); }
    if (frame.continueExit >= 0) { this.block = frame.continueExit; this.finalizer(last); if (this.open()) this.leaveLoop(false,id); }
    this.block = after; if (!this.reached(after)) this.terminate("unreachable",-1,[],id);
  }
  tryCatch(id: number, body: number, handler: number, typeId: number): void {
    const after: number = this.newBlock(id); let frame: rc<IrTryFrame> = this.openTry(id,false); this.statement(body);
    this.caught = this.closeTry(frame,after,typeId,id); this.statement(handler); if (this.open()) this.terminate("jump",-1,[after],id);
    this.block = after; if (!this.reached(after)) this.terminate("unreachable",-1,[],id);
  }
  reached(block: number): boolean { for (const b of this.result.functions[this.currentFunction].blocks) if (b.targets.includes(block)) return true; return false; }
  throwValue(value: number, id: number): void { this.split(); let targets: number[] = []; if (this.tries.length > 0) targets.push(this.tries[this.tries.length-1].handler); this.terminate("throw",value,targets,id); }
  // El try con finally más interior que se cruza al salir: el de la función entera, o el del bucle.
  crossed(kind: string): number {
    for (let at: number = this.tries.length-1; at >= 0; at = at-1) if (this.tries[at].finalizer && (kind == "return" || (kind == "break" ? this.breakTargets.length <= this.tries[at].breaks : this.continueTargets.length <= this.tries[at].continues))) return at;
    return -1;
  }
  exitBlock(at: number, id: number): number { const block: number = this.newBlock(id); this.result.functions[this.currentFunction].blocks[block].region = this.tries[at].outer; return block; }
  leaveReturn(value: number, id: number): void {
    // return desde un for…of: los generadores que se estaban recorriendo quedan terminados.
    for (const container of this.openGenerators) this.endGenerator(container,id);
    const at: number = this.crossed("return"); if (at < 0) { this.cleanup(0,id); this.terminate("return",value,[],id); return; }
    let frame: rc<IrTryFrame> = this.tries[at];
    if (value >= 0) {
      if (frame.returned < 0) {
        const kept: number = this.result.functions[this.currentFunction].bodyReturns; frame.returned = this.local(-1,kept,false,id);
        if (this.result.typeDefinitions[kept].resource) { this.cleanupScopes[frame.depth-1].places.push(frame.returned); if (at > 0) this.tries[at-1].places.push(frame.returned); }
      }
      this.emit("store",-1,[value],frame.returned,-1,"",id);
    }
    this.cleanup(frame.depth,id); if (frame.returnExit < 0) frame.returnExit = this.exitBlock(at,id); this.terminate("jump",-1,[frame.returnExit],id);
  }
  leaveLoop(breaking: boolean, id: number): void {
    const at: number = this.crossed(breaking ? "break" : "continue");
    if (at < 0) {
      const targets: number[] = breaking ? this.breakTargets : this.continueTargets; const depths: number[] = breaking ? this.breakDepths : this.continueDepths;
      this.cleanup(depths[depths.length-1],id); this.terminate("jump",-1,[targets[targets.length-1]],id); return;
    }
    let frame: rc<IrTryFrame> = this.tries[at]; this.cleanup(frame.depth,id); let exit: number = breaking ? frame.breakExit : frame.continueExit;
    if (exit < 0) { exit = this.exitBlock(at,id); if (breaking) frame.breakExit = exit; else frame.continueExit = exit; }
    this.terminate("jump",-1,[exit],id);
  }
  reference(id: number): number {
    let target: number = this.binding.files[this.module].valueTargets[id];
    if (target < 0 && id >= 0) {
      if (this.valueOffsets.length == 0) {
        let total: number = 0; for (const m of this.graph.modules) { this.valueOffsets.push(total); total = total + m.cached.result.ast.nodes.length; }
        for (let v: number = 0; v < total; v = v + 1) this.lastValueTargets.push(-1);
        for (const r of this.binding.references) if (r.space == "value" && r.module >= 0 && r.module < this.valueOffsets.length && r.node >= 0 && this.valueOffsets[r.module] + r.node < total) this.lastValueTargets[this.valueOffsets[r.module] + r.node] = r.target;
      }
      if (this.module >= 0 && this.module < this.valueOffsets.length && this.valueOffsets[this.module] + id < this.lastValueTargets.length) target = this.lastValueTargets[this.valueOffsets[this.module] + id];
    }
    return target;
  }
  place(symbol: number, id: number): number {
    if (symbol >= 0 && this.binding.symbols[symbol].kind == "receiver" && this.receiverOverride >= 0) return this.receiverOverride;
    const local: number = irIndex(this.symbols,symbol); if (local >= 0) return local;
    const global: number = irIndex(this.globalSymbols,symbol);
    if (global >= 0) {
      const p = this.result.globals[global]; this.symbols.push(symbol);
      { const pendingPush: rc<IrPlace> = new IrPlace(p.symbolId,p.typeId,global,false,this.source(id)); if (symbol >= 0) pendingPush.name = this.binding.symbols[symbol].name; this.result.functions[this.currentFunction].places.push(pendingPush); } return this.symbols.length-1;
    }
    this.fail(id,"Símbolo sin place local/global (captura o valor de función)"); return -1;
  }
  local(symbol: number, typeId: number, parameter: boolean, id: number): number {
    const place: number = this.symbols.length; this.symbols.push(symbol);
    const identity: string = symbol >= 0 ? this.checked.symbolIds[symbol] : "";
    { const pendingPush: rc<IrPlace> = new IrPlace(identity,typeId,-1,parameter,this.source(id)); this.result.functions[this.currentFunction].places.push(pendingPush); }
    if (symbol >= 0) this.result.functions[this.currentFunction].places[place].name = this.binding.symbols[symbol].name;
    if (parameter) this.freshCell(place,"parameter",id); return place;
  }
  // Una variable compartida con closures que sobreviven a la función vive en una celda. Cada vez que
  // se declara (cada vuelta de un bucle) estrena una; "copy" la separa conservando el valor.
  freshCell(place: number, text: string, id: number): void {
    const symbol: number = this.symbols[place]; const p = this.result.functions[this.currentFunction].places[place];
    if (symbol >= 0 && this.sharedSymbols.has(symbol) && p.global < 0 && p.kind == "local") this.emit("cell",-1,[],place,-1,text == "" && this.scopedSymbols.has(symbol) ? "scoped" : text,id);
  }
  // Las variables compartidas de un bloque existen desde que se entra en él: una closure puede
  // capturar la que se declara después.
  hoistShared(id: number): void {
    if (this.sharedSymbols.size == 0) return;
    for (const symbol of this.sharedSymbols) { const s = this.binding.symbols[symbol]; if (s.kind == "VariableDeclaration" && s.module == this.module && s.scope >= 0 && this.binding.files[s.module].nodeScopes[id] == s.scope && !this.globalSymbols.includes(symbol) && this.binding.files[s.module].parents[s.node] == id) this.variable(symbol,this.typeId(this.checked.symbolTypes[symbol],s.node),s.node); }
  }
  // Una variable nueva del programa.
  variable(symbol: number, typeId: number, id: number): number { if (this.sharedSymbols.has(symbol)) { const early: number = irIndex(this.symbols,symbol); if (early >= 0) return early; } const place: number = this.local(symbol,typeId,false,id); this.freshCell(place,"",id); return place; }
  memberFor(text: string, name: string, signature: string = ""): number {
    const nominal: number = canonicalSymbol(memoryValue(text)); if (nominal < 0) return -1;
    const owner = this.binding.symbols[nominal];
    let fallback: number = -1; let count: number = 0;
    for (let at: number = 0; at < this.binding.symbols.length; at = at+1) { const member = this.binding.symbols[at]; if (member.module == owner.module && member.scope >= 0 && this.binding.scopes[member.scope].node == owner.node && member.name == name && ["ClassMethod","InterfaceMethod"].includes(member.kind)) { if (signature == "" || this.memberType(text,at) == signature) return at; fallback = at; count = count+1; } }
    if (count == 0 && owner.kind == "ClassDeclaration") { const base: string = this.tree.base(text); if (base != "") return this.memberFor(base,name,signature); }
    return count == 1 ? fallback : -1;
  }
  memberType(text: string, member: number): string {
    let signature: string = this.checked.symbolTypes[member]; const nominal: number = canonicalSymbol(text);
    if (nominal < 0) return signature;
    const owner = this.binding.symbols[nominal]; const declaration = this.graph.modules[owner.module].cached.result.ast.nodes[owner.node];
    const actuals: string[] = genericArguments(text); let at: number = 0;
    for (const e of declaration.edges) if (e.role == EdgeRole.TypeParameters && at < actuals.length) { signature = replaceType(signature,"@"+numberToString(this.binding.files[owner.module].declarations[e.node]),actuals[at]); at = at+1; }
    return signature;
  }
  concreteDispatch(from: number, to: number, name: string, signature: number, id: number): void {
    for (const d of this.result.dispatches) if (d.interfaceType == to && d.concreteType == from && d.name == name && d.signature == signature) return;
    const actual: number = this.memberFor(this.result.types[from],name,this.result.types[signature]);
    if (actual < 0) { this.fail(id,"Implementación de interfaz sin método resuelto: "+name); return; }
    const method = this.binding.symbols[actual]; const declaration = this.graph.modules[method.module].cached.result.ast.nodes[method.node];
    let generic: boolean = false; for (const e of declaration.edges) if (e.role == EdgeRole.TypeParameters) generic = true;
    const holder: string = this.tree.owner(this.result.types[from],method.module,method.node);
    const callee: number = this.ensureFunction(method.module,method.node,generic ? this.result.types[signature] : this.memberType(holder,actual),holder,false);
    this.result.dispatches.push(new IrDispatch(to,from,name,signature,callee));
    const required = this.result.typeDefinitions[signature]; const target = this.result.functions[callee];
    this.implementation(target.returns,required.arguments[required.arguments.length-1],id);
    for (let at: number = 1; at < target.parameterTypes.length && at < required.arguments.length; at = at+1) this.implementation(required.arguments[at-1],target.parameterTypes[at],id);
  }
  requestDispatch(to: number, name: string, signature: number, id: number): void {
    let found: boolean = false; for (let at: number = 0; at < this.dispatchInterfaces.length; at = at+1) if (this.dispatchInterfaces[at] == to && this.dispatchNames[at] == name && this.dispatchSignatures[at] == signature) found = true;
    if (!found) { this.dispatchInterfaces.push(to); this.dispatchNames.push(name); this.dispatchSignatures.push(signature); }
    if (this.result.typeDefinitions[to].kind == "record") { this.selfVariant(to); const known: number[] = this.result.typeDefinitions[to].variants; for (const concrete of known) this.concreteDispatch(concrete,to,name,signature,id); return; }
    for (const concrete of this.result.typeDefinitions[to].variants) this.concreteDispatch(concrete,to,name,signature,id);
  }
  // Un objeto compartido se ve como interfaz sin copiarlo. Una interfaz solo con campos era un
  // registro con una copia de ellos; aquí pasa a guardar también las clases (y su propio registro).
  sharedImplementation(from: number, to: number, id: number): void {
    if (from == to) return; const a = this.result.typeDefinitions[from]; const b = this.result.typeDefinitions[to];
    if (this.refs && !["interface","intersection"].includes(b.kind)) { if (!["record","variant","interface","intersection"].includes(a.kind) || a.kind == b.kind) this.implementationInside(from,to,id); return; }
    if (!["interface","intersection"].includes(b.kind)) return;
    if (b.methods.length > 0) { this.implementation(from,to,id); return; }
    this.classPair(from,to); if (!b.variants.includes(to)) this.result.typeDefinitions[to].variants.push(to); if (a.kind == "record" && a.tag == "abstract") return;
    if (!this.result.typeDefinitions[to].variants.includes(from) && (a.kind == "record" || a.methods.length == 0)) this.result.typeDefinitions[to].variants.push(from);
    if (["interface","intersection"].includes(a.kind)) {
      let found: boolean = false; for (let at: number = 0; at < this.sharedFrom.length; at = at+1) if (this.sharedFrom[at] == from && this.sharedTo[at] == to) found = true;
      if (!found) { this.sharedFrom.push(from); this.sharedTo.push(to); }
      for (const concrete of a.variants) if (!this.result.typeDefinitions[to].variants.includes(concrete)) this.result.typeDefinitions[to].variants.push(concrete);
    }
  }
  implementation(from: number, to: number, id: number): void {
    if (from == to || from < 0 || to < 0) return;
    const a = this.result.typeDefinitions[from]; const b = this.result.typeDefinitions[to];
    if (["ref","constRef","readonly"].includes(a.kind)) { this.implementation(a.arguments[0],to,id); return; }
    if (["rc","constRc"].includes(a.kind) && ["rc","constRc"].includes(b.kind)) { this.sharedImplementation(a.arguments[0],b.arguments[0],id); return; }
    if (a.kind == "sum" && ["interface","intersection"].includes(b.kind)) { for (const alternative of a.arguments) this.implementation(alternative,to,id); return; }
    if (this.refs && this.implementationInside(from,to,id)) return;
    if (["interface","intersection"].includes(b.kind) && b.methods.length > 0) {
      if (["interface","intersection"].includes(a.kind)) {
        let found: boolean = false; for (let at: number = 0; at < this.interfaceFrom.length; at = at+1) if (this.interfaceFrom[at] == from && this.interfaceTo[at] == to) found = true;
        if (!found) { this.interfaceFrom.push(from); this.interfaceTo.push(to); }
        for (const concrete of a.variants) if (concrete != from) this.implementation(concrete,to,id); return;
      }
      if (a.kind != "record" && a.kind != "variant") return;
      if (a.resource && !b.resource) { this.fail(id,"Una interfaz copiable no puede borrar ownership del valor concreto"); return; }
      this.classPair(from,to); if (b.variants.includes(from) || (a.kind == "record" && a.tag == "abstract")) return;
      this.result.typeDefinitions[to].variants.push(from);
      let requirements: number[] = b.kind == "intersection" ? b.arguments : [to];
      for (const requirement of requirements) {
        const ownerId: number = canonicalSymbol(this.result.types[requirement]); if (ownerId < 0) continue;
        const owner = this.binding.symbols[ownerId];
        for (const e of this.graph.modules[owner.module].cached.result.ast.nodes[owner.node].edges) if (e.role == EdgeRole.Methods) {
          const member: number = this.binding.files[owner.module].declarations[e.node]; const name: string = this.binding.symbols[member].name;
          let generic: boolean = false; for (const parameter of this.graph.modules[owner.module].cached.result.ast.nodes[e.node].edges) if (parameter.role == EdgeRole.TypeParameters) generic = true;
          if (!generic) this.concreteDispatch(from,to,name,this.typeId(this.memberType(this.result.types[requirement],member),id),id);
        }
      }
      for (let at: number = 0; at < this.dispatchInterfaces.length; at = at+1) if (this.dispatchInterfaces[at] == to) this.concreteDispatch(from,to,this.dispatchNames[at],this.dispatchSignatures[at],id);
      return;
    }
    if (a.kind == b.kind && a.arguments.length == b.arguments.length && ["array","fixedArray","Optional","Result","tuple","pack"].includes(a.kind)) for (let at: number = 0; at < a.arguments.length; at = at+1) this.implementation(a.arguments[at],b.arguments[at],id);
  }
  // node:events: lo que se emite llega a oyentes que solo se conocen al ejecutar. Una clase que cumple la
  // interfaz con métodos que pide un oyente se prepara para verse como ella, igual que al convertirla.
  eventTypes(listener: boolean, formals: string[], id: number): void {
    if (this.graph.modules[this.module].file != this.graph.library+"/node/events.ts") return;
    if (!listener) { for (let at: number = 2; at < formals.length; at = at+1) { const given: number = this.typeId(formals[at],id); if (!this.eventInputs.includes(given)) this.eventInputs.push(given); } return; }
    for (const wanted of functionParams(formals[0])) { const taken: number = this.typeId(memoryValue(wanted),id); if (!this.eventOutputs.includes(taken)) this.eventOutputs.push(taken); }
  }
  eventPairs(id: number): void { for (const from of this.eventInputs) for (const to of this.eventOutputs) this.eventPair(from,to,id); }
  eventPair(from: number, to: number, id: number): void {
    const a = this.result.typeDefinitions[from]; const b = this.result.typeDefinitions[to]; if (a.kind == "Optional") { this.eventPair(a.arguments[0],to,id); return; } if (b.kind == "Optional") { this.eventPair(from,b.arguments[0],id); return; }
    // Con --ref-objects llega el objeto mismo: su clase tiene que valer como la interfaz del oyente, tenga métodos o no.
    if (this.refs && ["rc","constRc"].includes(a.kind)) { this.eventPair(a.arguments[0],to,id); return; } if (this.refs && ["rc","constRc"].includes(b.kind)) { this.eventPair(from,b.arguments[0],id); return; }
    if (b.kind != "interface" || (b.methods.length == 0 && !this.refs) || b.variants.includes(from)) return; if (a.kind == "interface" && !(this.refs && a.variants.length == 0 && a.methods.length == 0)) { for (const concrete of a.variants) if (concrete != from) this.eventPair(concrete,to,id); return; } if (!(a.kind == "record" || (this.refs && a.kind == "interface")) || a.resource) return;
    for (let at: number = 0; at < b.names.length; at = at+1) if (!a.names.includes(b.names[at]) && !(this.refs && this.result.typeDefinitions[b.fields[at]].kind == "Optional")) return; const owner = this.binding.symbols[canonicalSymbol(this.result.types[to])];
    for (const e of this.graph.modules[owner.module].cached.result.ast.nodes[owner.node].edges) if (e.role == EdgeRole.Methods && this.memberFor(this.result.types[from],this.graph.modules[owner.module].cached.result.ast.nodes[e.node].get(AttributeKind.Name)) < 0) return;
    if (this.refs) this.sharedImplementation(from,to,id); else this.implementation(from,to,id);
  }
  // Un Dog[] visto como Animal[] es el mismo array: sus Dog tienen que valer como Animal. Lo mismo
  // en Map, promesas y callbacks. Cada pareja se mira una vez (hay tipos recursivos).
  implementationInside(from: number, to: number, id: number): boolean {
    const a = this.result.typeDefinitions[from]; const b = this.result.typeDefinitions[to]; const held: string[] = ["rc","constRc"];
    if (held.includes(a.kind) != held.includes(b.kind) && !["sum","Optional"].includes(b.kind) && !["sum","Optional"].includes(a.kind)) { this.implementation(held.includes(a.kind) ? a.arguments[0] : from,held.includes(b.kind) ? b.arguments[0] : to,id); return true; }
    const inside: boolean = a.kind == b.kind && ["array","fixedArray","Optional","Result","tuple","pack","Map","Set","Promise","Generator","AsyncGenerator","function","record"].includes(a.kind); if (!inside && b.kind != "sum" && a.kind != "sum" && b.kind != "Optional" && a.kind != "Optional") return false;
    const key: string = numberToString(from)+">"+numberToString(to); if (this.seenPairs.has(key)) return true; this.seenPairs.add(key);
    if (a.kind == "Optional" && b.kind != "Optional") { this.implementation(a.arguments[0],to,id); return true; }
    if (b.kind == "Optional" && a.kind != "Optional") { this.implementation(from,b.arguments[0],id); return true; }
    if (a.kind == "sum") { for (const part of a.arguments) if (b.kind != "sum" || !b.arguments.includes(part)) this.implementation(part,to,id); return true; }
    if (b.kind == "sum") { const body: number = held.includes(a.kind) ? a.arguments[0] : from; for (const part of b.arguments) if (part != from && irAssignable(this.result,body,this.sharedKind(part) ? this.result.typeDefinitions[part].arguments[0] : part,0)) this.implementation(from,part,id); return true; }
    if (a.kind == "record") { for (let at: number = 0; at < a.fields.length && at < b.fields.length; at = at+1) this.implementation(a.fields[at],b.fields[at],id); return true; }
    for (let at: number = 0; at < a.arguments.length && at < b.arguments.length; at = at+1) if (a.kind == "function" && at < a.arguments.length-1) this.implementation(b.arguments[at],a.arguments[at],id); else this.implementation(a.arguments[a.kind == "function" ? a.arguments.length-1 : at],b.arguments[a.kind == "function" ? b.arguments.length-1 : at],id);
    return true;
  }
  sharedKind(typeId: number): boolean { return typeId >= 0 && ["rc","constRc"].includes(this.result.typeDefinitions[typeId].kind); }
  // Lo que hay dentro de un rc, para quien lo lee por valor.
  unshared(value: number, id: number): number { return this.refs && value >= 0 && this.sharedKind(this.valueType(value)) ? this.convert(value,this.result.typeDefinitions[this.valueType(value)].arguments[0],id) : value; }
  // El rc del que sale un place: el objeto al que se llama tiene que seguir vivo durante la llamada.
  holder(place: number, id: number): number {
    const p = this.result.functions[this.currentFunction].places[place]; if (p.kind != "deref" || p.base < 0) return -1; const base = this.result.functions[this.currentFunction].places[p.base];
    return this.sharedKind(base.typeId) ? this.emit("load",base.typeId,[],p.base,-1,"",id) : -1;
  }
  // De un valor a un objeto compartido: el recién hecho pasa a vivir en un rc.
  shareValue(value: number, typeId: number, id: number): number {
    const from: number = this.valueType(value); const body: number = this.result.typeDefinitions[typeId].arguments[0]; const shape = this.result.typeDefinitions[body];
    if (from == body) return this.emit("own",typeId,[value],-1,-1,"",id);
    // Una hija sigue siendo la hija; la misma clase con otros argumentos (Caja<Buffer> de una librería) se convierte.
    if (this.tree.any && shape.kind == "record" && this.result.typeDefinitions[from].kind == "record" && canonicalSymbol(this.result.types[from]) != canonicalSymbol(this.result.types[body])) return this.convert(this.emit("own",this.typeId("rc<"+this.result.types[from]+">",id),[value],-1,-1,"",id),typeId,id);
    if (["interface","intersection"].includes(shape.kind)) return this.convert(this.emit("own",this.typeId("rc<"+this.result.types[from]+">",id),[value],-1,-1,"",id),typeId,id);
    return this.emit("own",typeId,[this.convert(value,body,id)],-1,-1,"",id);
  }
  convert(value: number, typeId: number, id: number): number {
    if (value < 0) return value;
    if (this.result.functions[this.currentFunction].values[value] == typeId) return value;
    if (this.dynamics) { const changed: number = this.dynamicConvert(value,typeId,id); if (changed >= 0) return changed; }
    if (this.refs) {
      const from = this.result.typeDefinitions[this.valueType(value)]; const to = this.result.typeDefinitions[typeId]; const plain: boolean = ["record","interface","intersection","array","fixedArray","tuple","Map","Set"].includes(from.kind) || (from.kind == "runtime" && bytesType(this.result.types[this.valueType(value)]));
      if (plain && this.sharedKind(typeId)) { this.implementation(this.valueType(value),to.arguments[0],id); return this.shareValue(value,typeId,id); }
      if (plain && to.kind == "sum" && !to.arguments.includes(this.valueType(value))) for (const part of to.arguments) if (this.sharedKind(part) && irAssignable(this.result,this.valueType(value),this.result.typeDefinitions[part].arguments[0],0)) return this.convert(this.convert(value,part,id),typeId,id);
    }
    this.implementation(this.valueType(value),typeId,id);
    const shape = this.result.typeDefinitions[typeId];
    if (shape.kind == "Optional" && (shape.arguments[0] == this.valueType(value) || this.result.typeDefinitions[this.valueType(value)].kind != "Optional")) return this.emit("some",typeId,[this.convert(value,shape.arguments[0],id)],-1,-1,"",id);
    if (["ptr","constPtr","rc","constRc"].includes(shape.kind) && shape.arguments[0] == this.valueType(value)) return this.emit("own",typeId,[value],-1,-1,"",id);
    // new Dog() donde se pide un rc<Animal>: se comparte el Dog y se ve como Animal.
    if (["rc","constRc"].includes(shape.kind) && !["rc","constRc","ref","constRef"].includes(this.result.typeDefinitions[this.valueType(value)].kind)) return this.convert(this.emit("own",this.typeId("rc<"+this.result.types[this.valueType(value)]+">",id),[value],-1,-1,"",id),typeId,id);
    return this.emit("convert",typeId,[value],-1,-1,"",id);
  }
  decodeTemplatePart(raw: string): string { return decodeEscapes(raw); }

  // Llamada desde código sin excepciones a lo que puede lanzar: la llamada va en un try y da su Result.
  settledCall(id: number): number {
    const whole: string = this.checked.files[this.module].types[id]; const inner: string = this.checked.files[this.module].settled.get(id) ?? ""; const typeId: number = this.typeId(whole,id);
    this.checked.files[this.module].settled.delete(id); this.checked.files[this.module].types[id] = inner; let result: number = -1;
    if (genericBase(inner) == "Promise") result = this.runtime("!Promise.settle",typeId,[this.expression(id)],id,["runtime"]);
    else {
      const p: number = this.local(-1,typeId,false,id); this.track(p); const error: number = this.result.typeDefinitions[typeId].arguments[1]; const after: number = this.newBlock(id); let frame: rc<IrTryFrame> = this.openTry(id,false);
      let value: number = this.expression(id); if (value < 0) value = this.emit("constant",this.typeId("boolean",id),[],-1,-1,"true",id);
      this.emit("store",-1,[this.emit("result",typeId,[value],-1,-1,"Ok",id)],p,-1,"",id); const caught: number = this.refs ? this.convert(this.closeTry(frame,after,this.typeId(this.sharedKind(error) ? this.result.types[error] : "rc<"+this.result.types[error]+">",id),id),error,id) : this.closeTry(frame,after,error,id);
      this.emit("store",-1,[this.emit("result",typeId,[caught],-1,-1,"Err",id)],p,-1,"",id); this.terminate("jump",-1,[after],id); this.block = after;
      result = this.emit(this.result.typeDefinitions[typeId].resource ? "move" : "load",typeId,[],p,-1,"",id);
    }
    this.checked.files[this.module].settled.set(id,inner); this.checked.files[this.module].types[id] = whole; return result;
  }
  expression(id: number): number {
    if (id < 0) return -1; if (this.checked.files[this.module].settled.size > 0 && this.checked.files[this.module].settled.has(id)) return this.settledCall(id);
    for (let at: number = this.overrideNodes.length-1; at >= 0; at = at-1) if (this.overrideNodes[at] == id) return this.emit("load",this.result.functions[this.currentFunction].places[this.overridePlaces[at]].typeId,[],this.overridePlaces[at],-1,"",id);
    const metaIdx: number = getMetaNodeIndex(this.checked.files[this.module],id);
    if (metaIdx >= 0) {
      const lowered: number = this.lowerMeta(id,metaIdx);
      const conversion: string = this.checked.files[this.module].conversions[id];
      return lowered >= 0 && conversion != "" && !["ref","constRef"].includes(memoryMode(conversion)) ? this.convert(lowered,this.typeId(conversion,id),id) : lowered;
    }
    if (this.checked.files[this.module].constantStates[id] == "evaluated") { const known: number = this.evaluatedConstant(id); return this.refs ? this.convert(known,this.typeId(this.checked.files[this.module].conversions[id] != "" ? this.checked.files[this.module].conversions[id] : this.checked.files[this.module].types[id],id),id) : known; }
    if (this.checked.files[this.module].constantStates[id] == "json" && !this.refs) { const built: number = this.jsonConstant(id); if (built >= 0) return built; }
    // `undefined`: solo existe como valor de un T | undefined, es decir,
    // un Optional<T> vacío.
    if (this.writtenAbsent(id)) return this.emit("constant",this.typeId("string",id),[],-1,-1,this.attributeOf(id,AttributeKind.Name),id);
    if (this.isUndefined(id)) {
      const target: string = this.checked.files[this.module].conversions[id]; if (this.dynamics && dynamicType(target)) return this.anyValue(id);
      if (genericBase(target) != "Optional") this.fail(id,"undefined solo puede usarse donde se espera un T | undefined");
      return this.emit("none",this.typeId(target,id),[],-1,-1,this.emptyKind(id),id);
    }
    const conversion: string = this.checked.files[this.module].conversions[id];
    // #244: un weak se crea prestando el rc de su variable: copiarlo a un temporal mantendría vivo el objeto.
    if (genericBase(conversion) == "weak" && this.purePlace(id)) {
      const source: number = this.typeId(this.checked.files[this.module].types[id],id); const p: number = this.unwrappedPlace(id,source);
      if (p >= 0 && this.result.functions[this.currentFunction].places[p].typeId == source) return this.convert(this.emit("borrow",this.typeId("constRef<"+this.result.types[source]+">",id),[],p,-1,"constRef",id),this.typeId(conversion,id),id);
    }
    let value: number = this.expressionInner(id);
    if (conversion != "" && !["ref","constRef"].includes(memoryMode(conversion))) value = this.convert(value,this.typeId(conversion,id),id); return value;
  }
  lowerMetaStringArray(items: string[], id: number): number {
    const strType: number = this.typeId("string",id);
    const plainArrType: number = this.typeId("string[]",id);
    let values: number[] = [];
    let names: string[] = [];
    for (const item of items) {
      values.push(this.emit("constant",strType,[],-1,-1,item,id));
      names.push("value");
    }
    const built: number = this.emit("aggregate",plainArrType,values,-1,-1,"",id);
    this.setNames(names);
    const wantedType: number = this.typeId(this.checked.files[this.module].types[id],id);
    return this.refs && wantedType != plainArrType ? this.convert(built,wantedType,id) : built;
  }
  lowerMetaByteArray(bytes: number[], id: number): number {
    const numType: number = this.typeId("number",id);
    const plainArrType: number = this.typeId("number[]",id);
    let values: number[] = [];
    let names: string[] = [];
    for (const b of bytes) {
      values.push(this.emit("constant",numType,[],-1,-1,numberToString(b),id));
      names.push("value");
    }
    const built: number = this.emit("aggregate",plainArrType,values,-1,-1,"",id);
    this.setNames(names);
    const wantedType: number = this.typeId(this.checked.files[this.module].types[id],id);
    return this.refs && wantedType != plainArrType ? this.convert(built,wantedType,id) : built;
  }
  lowerMeta(id: number, metaIdx: number): number {
    const meta = this.checked.files[this.module].metaNodes[metaIdx];
    const strType: number = this.typeId("string",id);
    if (meta.kind == "string") return this.emit("constant",strType,[],-1,-1,meta.text,id);
    if (meta.kind == "typeName" || meta.kind == "nameofType") {
      const resolvedExpr: string = this.resolved(meta.typeExpr);
      const shown: string = meta.text != "" && meta.typeExpr.indexOf("@",0) < 0 ? meta.text : formatMetaType(this.graph,this.binding,this.checked,resolvedExpr);
      return this.emit("constant",strType,[],-1,-1,shown,id);
    }
    if (meta.kind == "stringArray") return this.lowerMetaStringArray(meta.items,id);
    if (meta.kind == "byteArray") return this.lowerMetaByteArray(meta.byteValues,id);
    if (meta.kind == "fieldNames") {
      const resolvedExpr: string = this.resolved(meta.typeExpr);
      const fields = collectVisibleFields(this.graph,this.binding,this.checked,meta.targetModule,meta.targetNode,resolvedExpr);
      let names: string[] = [];
      for (const f of fields) names.push(f.name);
      return this.lowerMetaStringArray(names,id);
    }
    if (meta.kind == "funcInfo") {
      const fiSid: number = metaClassSymbol(this.graph,this.binding,"FuncInfo");
      const piSid: number = metaClassSymbol(this.graph,this.binding,"ParamInfo");
      const piPlain: string = "#" + numberToString(piSid);
      const fiPlain: string = "#" + numberToString(fiSid);
      const piPlainType: number = this.typeId(piPlain,id);
      const fiPlainType: number = this.typeId(fiPlain,id);
      const piArrFieldType: number = this.result.typeDefinitions[fiPlainType].fields[1];
      const piArrPlainType: number = this.sharedKind(piArrFieldType) ? this.result.typeDefinitions[piArrFieldType].arguments[0] : piArrFieldType;
      const piElemType: number = this.result.typeDefinitions[piArrPlainType].arguments[0];
      const numType: number = this.typeId("number",id);
      const boolType: number = this.typeId("boolean",id);

      let paramVals: number[] = [];
      let paramSlotNames: string[] = [];
      for (const p of meta.params) {
        const rec: number = this.emit("record",piPlainType,[
          this.emit("constant",strType,[],-1,-1,p.name,id),
          this.emit("constant",strType,[],-1,-1,p.typeName,id),
          this.emit("constant",numType,[],-1,-1,numberToString(p.index),id),
          this.emit("constant",boolType,[],-1,-1,p.hasDefault ? "true" : "false",id),
          this.emit("constant",boolType,[],-1,-1,p.isRest ? "true" : "false",id)
        ],-1,-1,"",id);
        this.setNames(["name","type","index","hasDefault","isRest"]);
        paramVals.push(piElemType != piPlainType ? this.convert(rec,piElemType,id) : rec);
        paramSlotNames.push("value");
      }
      const paramsArrRaw: number = this.emit("aggregate",piArrPlainType,paramVals,-1,-1,"",id);
      this.setNames(paramSlotNames);
      const paramsArr: number = piArrFieldType != piArrPlainType ? this.convert(paramsArrRaw,piArrFieldType,id) : paramsArrRaw;
      const fiRec: number = this.emit("record",fiPlainType,[
        this.emit("constant",strType,[],-1,-1,meta.text,id),
        paramsArr,
        this.emit("constant",strType,[],-1,-1,meta.returnType,id),
        this.emit("constant",boolType,[],-1,-1,meta.isAsync ? "true" : "false",id),
        this.emit("constant",strType,[],-1,-1,meta.moduleName,id),
        this.emit("constant",numType,[],-1,-1,numberToString(meta.line),id)
      ],-1,-1,"",id);
      this.setNames(["name","params","returnType","isAsync","module","line"]);
      const wantedType: number = this.typeId(this.checked.files[this.module].types[id],id);
      return this.refs && wantedType != fiPlainType ? this.convert(fiRec,wantedType,id) : fiRec;
    }
    if (meta.kind == "callerName" || meta.kind == "callerLine" || meta.kind == "argText") {
      if (this.metaCallNodes.length == 0) {
        this.fail(id,"callerName/callerLine/argText requiere un punto de llamada conocido");
        return -1;
      }
      const siteMod: number = this.metaCallModules[this.metaCallModules.length - 1];
      const siteNode: number = this.metaCallNodes[this.metaCallNodes.length - 1];
      if (meta.kind == "callerName") {
        const enc = enclosingCallableInfo(this.graph,this.binding,siteMod,siteNode);
        return this.emit("constant",strType,[],-1,-1,enc.name,id);
      }
      if (meta.kind == "callerLine") {
        const line: number = this.graph.modules[siteMod].cached.result.ast.nodes[siteNode].start.line;
        return this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(line),id);
      }
      const callAst = this.graph.modules[siteMod].cached.result.ast.nodes[siteNode];
      let at: number = 0;
      let argNode: number = -1;
      for (const edge of callAst.edges) if (edge.role == EdgeRole.Args) {
        const pos: number = this.checked.files[siteMod].argumentParameters[edge.node] >= 0 ? this.checked.files[siteMod].argumentParameters[edge.node] : at;
        if (pos == meta.paramIndex) {
          const argAst = this.graph.modules[siteMod].cached.result.ast.nodes[edge.node];
          argNode = argAst.kind == NodeKind.NamedArgumentExpression ? bindingChild(argAst,EdgeRole.Value) : edge.node;
          break;
        }
        at = at + 1;
      }
      const fileText: string = argNode >= 0 ? readText(this.graph.modules[siteMod].file) : "";
      const slice: string = argNode >= 0 ? sourceSliceOf(this.graph,siteMod,argNode,fileText) : "";
      return this.emit("constant",strType,[],-1,-1,slice,id);
    }
    if (meta.kind == "forEachField") {
      const objSymType: string = this.resolved(this.checked.symbolTypes[meta.objSym]);
      const objTypeId: number = this.typeId(objSymType,id);
      const objPlace: number = this.variable(meta.objSym,objTypeId,id);
      const objVal: number = borrowedType(objSymType) ? this.argumentValue(meta.objArg,objSymType) : this.convert(this.expression(meta.objArg),objTypeId,id);
      this.emit("store",-1,[objVal],objPlace,-1,"",id);
      this.track(objPlace);
      for (const step of meta.stepNodes) {
        if (this.kindOf(step) == NodeKind.BlockStatement) {
          const nextBlock: number = this.newBlock(step);
          this.metaReturnTargets.push(nextBlock);
          this.metaReturnDepths.push(this.cleanupScopes.length);
          this.statement(step);
          if (this.open()) this.terminate("jump",-1,[nextBlock],step);
          this.metaReturnTargets.pop();
          this.metaReturnDepths.pop();
          this.block = nextBlock;
        } else {
          const value: number = this.expression(step);
          if (value >= 0 && this.result.typeDefinitions[this.valueType(value)].resource && ![NodeKind.AssignmentExpression,NodeKind.CompoundAssignmentExpression].includes(this.kindOf(step))) {
            this.emit("dropValue",-1,[value],-1,-1,"",step);
          }
        }
      }
      return -1;
    }
    if (meta.kind == "bool") {
      return this.emit("constant",this.typeId("boolean",id),[],-1,-1,meta.boolValue ? "true" : "false",id);
    }
    if (meta.kind == "isSameType") {
      const a: string = memoryValue(this.resolved(meta.typeExpr));
      const b: string = memoryValue(this.resolved(meta.typeExprB));
      return this.emit("constant",this.typeId("boolean",id),[],-1,-1,a == b ? "true" : "false",id);
    }
    if (meta.kind == "noop") return -1;
    if (meta.kind == "fieldsOf") {
      const fiSid: number = metaClassSymbol(this.graph,this.binding,"FieldInfo");
      const fiPlain: string = "#" + numberToString(fiSid);
      const fiPlainType: number = this.typeId(fiPlain,id);
      const wantedArrType: number = this.typeId(this.checked.files[this.module].types[id],id);
      const arrPlainType: number = this.sharedKind(wantedArrType) ? this.result.typeDefinitions[wantedArrType].arguments[0] : wantedArrType;
      const elemType: number = this.result.typeDefinitions[arrPlainType].arguments[0];
      const boolType: number = this.typeId("boolean",id);
      let vals: number[] = [];
      let slotNames: string[] = [];
      for (const f of meta.fieldInfos) {
        const rec: number = this.emit("record",fiPlainType,[
          this.emit("constant",strType,[],-1,-1,f.name,id),
          this.emit("constant",strType,[],-1,-1,f.typeName,id),
          this.emit("constant",boolType,[],-1,-1,f.optional ? "true" : "false",id),
          this.emit("constant",boolType,[],-1,-1,f.isReadonly ? "true" : "false",id),
          this.emit("constant",strType,[],-1,-1,f.visibility,id),
          this.emit("constant",boolType,[],-1,-1,f.hasDefault ? "true" : "false",id)
        ],-1,-1,"",id);
        this.setNames(["name","type","optional","isReadonly","visibility","hasDefault"]);
        vals.push(elemType != fiPlainType ? this.convert(rec,elemType,id) : rec);
        slotNames.push("value");
      }
      const arrRaw: number = this.emit("aggregate",arrPlainType,vals,-1,-1,"",id);
      this.setNames(slotNames);
      return wantedArrType != arrPlainType ? this.convert(arrRaw,wantedArrType,id) : arrRaw;
    }
    if (meta.kind == "methodsOf") {
      const miSid: number = metaClassSymbol(this.graph,this.binding,"MethodInfo");
      const miPlain: string = "#" + numberToString(miSid);
      const miPlainType: number = this.typeId(miPlain,id);
      const wantedArrType: number = this.typeId(this.checked.files[this.module].types[id],id);
      const arrPlainType: number = this.sharedKind(wantedArrType) ? this.result.typeDefinitions[wantedArrType].arguments[0] : wantedArrType;
      const elemType: number = this.result.typeDefinitions[arrPlainType].arguments[0];
      const numType: number = this.typeId("number",id);
      const boolType: number = this.typeId("boolean",id);
      let vals: number[] = [];
      let slotNames: string[] = [];
      for (const m of meta.methodInfos) {
        const rec: number = this.emit("record",miPlainType,[
          this.emit("constant",strType,[],-1,-1,m.name,id),
          this.emit("constant",strType,[],-1,-1,m.returnType,id),
          this.emit("constant",numType,[],-1,-1,numberToString(m.paramCount),id),
          this.emit("constant",boolType,[],-1,-1,m.isAsync ? "true" : "false",id),
          this.emit("constant",boolType,[],-1,-1,m.isStatic ? "true" : "false",id),
          this.emit("constant",strType,[],-1,-1,m.visibility,id)
        ],-1,-1,"",id);
        this.setNames(["name","returnType","paramCount","isAsync","isStatic","visibility"]);
        vals.push(elemType != miPlainType ? this.convert(rec,elemType,id) : rec);
        slotNames.push("value");
      }
      const arrRaw: number = this.emit("aggregate",arrPlainType,vals,-1,-1,"",id);
      this.setNames(slotNames);
      return wantedArrType != arrPlainType ? this.convert(arrRaw,wantedArrType,id) : arrRaw;
    }
    this.fail(id,"Intrínseco estatic:meta desconocido: " + meta.kind);
    return -1;
  }
  materializeConstant(evaluator: constRef<NativeComptime>, value: number, id: number): number {
    const item = evaluator.values[value]; const typeId: number = this.typeId(item.typeName,id);
    if (["number","integer","boolean","string"].includes(item.kind)) return this.emit("constant",typeId,[],-1,-1,item.kind == "integer" ? constantIntegerText(item) : item.kind == "number" ? numberToString(item.scalar) : item.kind == "boolean" ? item.scalar == 1 ? "true" : "false" : item.text,id);
    let values: number[] = []; for (const entry of item.entries) values.push(this.materializeConstant(evaluator,entry,id));
    if (item.kind == "optional") return values.length == 0 ? this.emit("none",typeId,[],-1,-1,"",id) : this.emit("some",typeId,values,-1,-1,"",id);
    if (item.kind == "result") return this.emit("result",typeId,values,-1,-1,item.text == "error" ? "Err" : "Ok",id);
    if (item.kind == "array") { const result: number = this.emit("aggregate",typeId,values,-1,-1,"",id); let names: string[] = []; for (const entry of values) names.push("value"); this.setNames(names); return result; }
    if (item.kind == "object") { const result: number = this.emit("record",typeId,values,-1,-1,"",id); this.setNames(item.keys); return result; }
    this.fail(id,"Constante sin representación materializable: "+item.kind); return -1;
  }
  // #273: JSON.parse<T>("texto constante") ya comprobado por el checker: el valor
  // se construye al compilar (Ok(valor) sin parsear al ejecutar). Si T tiene algo
  // que no se sabe construir así (JsonValue, uniones, Map…) se deja la llamada.
  jsonConstant(id: number): number {
    const resultType: number = this.typeId(this.checked.files[this.module].types[id],id);
    if (this.result.typeDefinitions[resultType].kind != "Result" || !this.jsonBuildable(this.result.typeDefinitions[resultType].arguments[0],0)) return -1;
    let text: number = -1; for (const edge of this.node(id).edges) if (edge.role == EdgeRole.Args) text = edge.node;
    if (text < 0) return -1;
    this.jsonText = this.attributeOf(text,AttributeKind.Value); this.jsonAt = 0;
    // \uXXXX: se deja para el parser de ejecución.
    if (this.jsonText.includes("\\u", 0)) return -1;
    const value: number = this.jsonBuild(this.result.typeDefinitions[resultType].arguments[0],id); if (value < 0) return -1;
    return this.emit("result",resultType,[value],-1,-1,"Ok",id);
  }
  jsonBuildable(typeId: number, depth: number): boolean {
    if (depth > 32) return false;
    const shape = this.result.typeDefinitions[typeId]; const text: string = this.result.types[typeId];
    if (text == "number" || text == "string" || text == "boolean") return true;
    if (shape.kind == "Optional" || shape.kind == "array") return this.jsonBuildable(shape.arguments[0],depth+1);
    if (shape.kind == "interface" || shape.kind == "record") { for (const field of shape.fields) if (!this.jsonBuildable(field,depth+1)) return false; return true; }
    return false;
  }
  jsonSpace(): void { while (this.jsonAt < this.jsonText.length && " \t\n\r".includes(this.jsonText.charAt(this.jsonAt), 0)) this.jsonAt = this.jsonAt + 1; }
  jsonString(): string {
    let value: string = ""; this.jsonAt = this.jsonAt + 1;
    while (this.jsonAt < this.jsonText.length && this.jsonText.charAt(this.jsonAt) != "\"") {
      let c: string = this.jsonText.charAt(this.jsonAt);
      if (c == "\\") {
        this.jsonAt = this.jsonAt + 1; c = this.jsonText.charAt(this.jsonAt);
        if (c == "n") c = "\n"; else if (c == "t") c = "\t"; else if (c == "r") c = "\r"; else if (c == "b") c = "\b"; else if (c == "f") c = "\f";
        else if (c == "u") this.jsonEscapes = true;
      }
      value = value + c; this.jsonAt = this.jsonAt + 1;
    }
    this.jsonAt = this.jsonAt + 1; return value;
  }
  // Salta un valor JSON (los campos que T no tiene).
  jsonSkip(): void {
    this.jsonSpace(); const c: string = this.jsonText.charAt(this.jsonAt);
    if (c == "\"") { this.jsonString(); return; }
    if (c != "{" && c != "[") { while (this.jsonAt < this.jsonText.length && !",}] \t\n\r".includes(this.jsonText.charAt(this.jsonAt), 0)) this.jsonAt = this.jsonAt + 1; return; }
    let depth: number = 0;
    while (this.jsonAt < this.jsonText.length) {
      const d: string = this.jsonText.charAt(this.jsonAt);
      if (d == "\"") { this.jsonString(); if (depth == 0) return; continue; }
      if (d == "{" || d == "[") depth = depth + 1;
      if (d == "}" || d == "]") { depth = depth - 1; if (depth == 0) { this.jsonAt = this.jsonAt + 1; return; } }
      this.jsonAt = this.jsonAt + 1;
    }
  }
  jsonBuild(typeId: number, id: number): number {
    this.jsonSpace(); const shape = this.result.typeDefinitions[typeId]; const text: string = this.result.types[typeId];
    const c: string = this.jsonText.charAt(this.jsonAt);
    if (shape.kind == "Optional") {
      if (c == "n") { this.jsonAt = this.jsonAt + 4; return this.emit("none",typeId,[],-1,-1,"missing",id); }
      const inner: number = this.jsonBuild(shape.arguments[0],id); if (inner < 0) return -1; return this.emit("some",typeId,[inner],-1,-1,"",id);
    }
    if (text == "string") return this.emit("constant",typeId,[],-1,-1,this.jsonString(),id);
    if (text == "boolean") { const yes: boolean = c == "t"; this.jsonAt = this.jsonAt + (yes ? 4 : 5); return this.emit("constant",typeId,[],-1,-1,yes ? "true" : "false",id); }
    if (text == "number") {
      const start: number = this.jsonAt; while (this.jsonAt < this.jsonText.length && "0123456789.eE+-".includes(this.jsonText.charAt(this.jsonAt), 0)) this.jsonAt = this.jsonAt + 1;
      return this.emit("constant",typeId,[],-1,-1,this.jsonText.slice(start,this.jsonAt),id);
    }
    if (shape.kind == "array") {
      let values: number[] = []; let names: string[] = []; this.jsonAt = this.jsonAt + 1; this.jsonSpace();
      while (this.jsonAt < this.jsonText.length && this.jsonText.charAt(this.jsonAt) != "]") {
        const item: number = this.jsonBuild(shape.arguments[0],id); if (item < 0) return -1; values.push(item); names.push("value");
        this.jsonSpace(); if (this.jsonText.charAt(this.jsonAt) == ",") this.jsonAt = this.jsonAt + 1; this.jsonSpace();
      }
      this.jsonAt = this.jsonAt + 1; const result: number = this.emit("aggregate",typeId,values,-1,-1,"",id); this.setNames(names); return result;
    }
    // Objeto: los campos en el orden de T; los que faltan son opcionales (none).
    let found: number[] = []; for (const field of shape.fields) found.push(-1);
    this.jsonAt = this.jsonAt + 1; this.jsonSpace();
    while (this.jsonAt < this.jsonText.length && this.jsonText.charAt(this.jsonAt) != "}") {
      const key: string = this.jsonString(); this.jsonSpace(); this.jsonAt = this.jsonAt + 1;
      let at: number = -1; for (let index: number = 0; index < shape.names.length; index = index + 1) if (shape.names[index] == key) at = index;
      if (at < 0) this.jsonSkip(); else { const value: number = this.jsonBuild(shape.fields[at],id); if (value < 0) return -1; found[at] = value; }
      this.jsonSpace(); if (this.jsonText.charAt(this.jsonAt) == ",") this.jsonAt = this.jsonAt + 1; this.jsonSpace();
    }
    this.jsonAt = this.jsonAt + 1;
    let values: number[] = []; let names: string[] = [];
    for (let at: number = 0; at < shape.fields.length; at = at + 1) {
      if (found[at] < 0) { if (this.result.typeDefinitions[shape.fields[at]].kind != "Optional") return -1; found[at] = this.emit("none",shape.fields[at],[],-1,-1,"",id); }
      values.push(found[at]); names.push(shape.names[at]);
    }
    const result: number = this.emit("record",typeId,values,-1,-1,"",id); this.setNames(names); return result;
  }
  evaluatedConstant(id: number): number {
    let evaluator = new NativeComptime(this.graph,this.binding,this.checked); evaluator.evaluate(this.module,id,true);
    if (evaluator.failure != "") { this.fail(id,"No se pudo materializar constante comprobada: "+evaluator.failureCode); return -1; }
    return this.materializeConstant(evaluator,evaluator.lastValue,id);
  }
  binary(op: string, left: number, right: number, expected: number, id: number): number {
    left = this.readValue(left,id); right = this.readValue(right,id);
    if (left < 0 || right < 0) return -1;
    if (this.dynamics && (this.isAny(this.valueType(left)) || this.isAny(this.valueType(right)))) return this.anyBinary(op,this.toAny(left,id),this.toAny(right,id),expected,id);
    if (op == ">>>") { const plain: number = this.typeId("number",id); return this.runtime("numeric.unsignedShiftRight",plain,[this.convert(left,plain,id),this.convert(right,plain,id)],id,["runtime","read"]); }
    if (this.result.typeDefinitions[this.valueType(left)].kind == "enum") left = this.convert(left,this.result.typeDefinitions[this.valueType(left)].arguments[0],id);
    if (this.result.typeDefinitions[this.valueType(right)].kind == "enum") right = this.convert(right,this.result.typeDefinitions[this.valueType(right)].arguments[0],id);
    const a: string = this.result.types[this.valueType(left)]; const b: string = this.result.types[this.valueType(right)];
    let resultType: number = expected;
    if (numericType(a) && numericType(b)) {
      const promoted: number = this.typeId(nativeBinaryPromotion(a,b,op),id);
      left = this.convert(left,promoted,id); right = this.convert(right,this.typeId(op == "<<" || op == ">>" ? nativeUnaryPromotion(b) : this.result.types[promoted],id),id);
      if (!["==","!=","<",">","<=",">="].includes(op)) resultType = promoted;
    }
    if ((op == "==" || op == "!=") && a != b) {
      let x = this.result.typeDefinitions[this.valueType(left)]; let y = this.result.typeDefinitions[this.valueType(right)];
      const optional: boolean = x.kind == "Optional" || y.kind == "Optional"; if (x.kind == "Optional") x = this.result.typeDefinitions[x.arguments[0]]; if (y.kind == "Optional") y = this.result.typeDefinitions[y.arguments[0]];
      if (["rc","constRc"].includes(x.kind) && ["rc","constRc"].includes(y.kind)) {
        // Se comparan como la interfaz de los dos; constRc si alguno lo es.
        const wide: number = x.arguments[0] != y.arguments[0] && irAssignable(this.result,x.arguments[0],y.arguments[0],0) ? y.arguments[0] : x.arguments[0]; const view: string = (x.kind == "constRc" || y.kind == "constRc" ? "constRc<" : "rc<")+this.result.types[wide]+">"; const shared: number = this.typeId(optional ? "Optional<"+view+">" : view,id);
        left = this.convert(left,shared,id); right = this.convert(right,shared,id);
      }
    }
    // Una unión y uno de sus objetos: se comparan como la unión.
    if (this.refs && (op == "==" || op == "!=") && this.valueType(left) != this.valueType(right)) { const l: number = this.valueType(left); const r: number = this.valueType(right); if (irAssignable(this.result,l,r,0)) left = this.convert(left,r,id); else if (irAssignable(this.result,r,l,0)) right = this.convert(right,l,id); }
    if (op == "+" && (a == "string" || b == "string")) { const stringType: number = this.typeId("string",id); left = this.convert(left,stringType,id); right = this.convert(right,stringType,id); resultType = stringType; }
    return this.emit("binary",resultType,[left,right],-1,-1,op,id);
  }
  readValue(value: number, id: number): number {
    if (value < 0) return value; const shape = this.result.typeDefinitions[this.valueType(value)];
    if (["ref","constRef","readonly"].includes(shape.kind)) return this.convert(value,shape.arguments[0],id);
    // Un valor de tipo "a" | "b" opera como el primitivo que es.
    if (shape.kind == "literal") return this.convert(value,shape.discriminatorType,id); return value;
  }
  expressionInner(id: number): number {
    const n = this.node(id); const kind: NodeKind = n.kind;
    const exact: string = this.checked.files[this.module].exactIntegers[id];
    const converted: string = this.checked.files[this.module].conversions[id];
    const valueType: string = exact != "" && (converted == "i64" || converted == "u64") ? converted : this.checked.files[this.module].types[id];
    // #236: una llamada que devuelve never no da valor (en C++ la función es void).
    const typeId: number = this.typeId(valueType == "never" && (kind == NodeKind.CallExpression || kind == NodeKind.MemberCallExpression) ? "void" : valueType,id);
    // Signed minimums and exact u64 values must never pass through a double
    // or through an out-of-range positive signed intermediate.
    if (this.dynamics) { const made: number = this.dynamicLower(id,typeId); if (made != -2) return made; }
    if (exact != "" && (kind == NodeKind.LiteralExpression || kind == NodeKind.UnaryExpression)) return this.emit("constant",typeId,[],-1,-1,exact,id);
    if (kind == NodeKind.LiteralExpression && n.get(AttributeKind.Form) == "caught") return this.caught;
    if (kind == NodeKind.LiteralExpression) {
      let text: string = n.get(AttributeKind.LiteralType) == "number" ? n.get(AttributeKind.Raw) : n.get(AttributeKind.Value);
      // #414: las partes de un tagged template llegan en crudo, como las de un template.
      if (n.get(AttributeKind.Form) == "template") text = this.decodeTemplatePart(text);
      const exact: string = this.checked.files[this.module].exactIntegers[id]; if (exact != "") text = exact;
      return this.emit("constant",typeId,[],-1,-1,text,id);
    }
    if (kind == NodeKind.SpreadElement) {
      const source: number = bindingChild(n,EdgeRole.Expression); const plain: string = memoryValue(this.resolved(this.checked.files[this.module].types[source])); const value: number = this.expression(source);
      return plain == "string" || ["Generator","Set","Map"].includes(genericBase(plain)) ? (this.refs && this.sharedKind(typeId) ? this.convert(this.runtime("!Array.from",this.result.typeDefinitions[typeId].arguments[0],[this.readValue(this.unshared(value,id),id)],id,["runtime","read"]),typeId,id) : this.runtime("!Array.from",typeId,[this.readValue(value,id)],id,["runtime","read"])) : value;
    }
    if (kind == NodeKind.ArrayLiteralExpression && ["Set","Map"].includes(genericBase(memoryValue(this.result.types[typeId])))) return this.classConstruct(id,typeId);
    if (kind == NodeKind.ArrayLiteralExpression || kind == NodeKind.ObjectLiteralExpression) return this.shapeConstruct(id,typeId);
    if (kind == NodeKind.AwaitExpression) return this.awaitValue(id,bindingChild(n,EdgeRole.Operand),typeId);
    if ((kind == NodeKind.MemberExpression || kind == NodeKind.MemberCallExpression) && n.get(AttributeKind.Optional) == "true" && !this.optionalActive.includes(id)) return this.optionalAccess(id,typeId);
    if (kind == NodeKind.NewExpression && this.result.typeDefinitions[typeId].kind == "Promise") {
      const executor: number = this.childOf(id,EdgeRole.Args); const wanted: string = functionParams(this.resolved(this.checked.files[this.module].signatures[id]))[0];
      return this.runtime("!Promise.new",typeId,[this.convert(this.argumentValue(executor,wanted),this.typeId(wanted,executor),executor)],id,["runtime","opaque"]);
    }
    if (kind == NodeKind.NewExpression) return this.classConstruct(id,typeId);
    if (kind == NodeKind.MemberCallExpression && this.chainCall(id)) { const p: number = this.chainedPlace(id); if (this.refs && p >= 0) { const same: number = this.holder(p,id); if (same >= 0) return same; } return p < 0 ? -1 : this.emit("load",this.result.functions[this.currentFunction].places[p].typeId,[],p,-1,"",id); }
    if (kind == NodeKind.MemberCallExpression) return this.methodCall(id,typeId);
    if (kind == NodeKind.IndexExpression && this.restIndex(id)) { const map: number = this.restPlace(bindingChild(n,EdgeRole.Object),id); return this.runtime("Map.get",typeId,[this.emit("borrow",this.typeId("constRef<"+this.result.types[this.result.functions[this.currentFunction].places[map].typeId]+">",id),[],map,-1,"constRef",id),this.expression(bindingChild(n,EdgeRole.Index))],id,["runtime"]); }
    if (kind == NodeKind.IndexExpression && this.refs && this.mapIndex(id) && this.result.typeDefinitions[typeId].kind != "Optional") {
      const wide: number = this.typeId("Optional<"+this.result.types[typeId]+">",id); const found: number = this.runtime("Map.get",wide,[this.mapReceiver(bindingChild(n,EdgeRole.Object),id),this.expression(bindingChild(n,EdgeRole.Index))],id,["runtime"]);
      const held: number = this.local(-1,wide,false,id); this.emit("store",-1,[found],held,-1,"",id); this.track(held);
      return this.emit("load",typeId,[],this.presentPlace(held,"No existe esa clave",id),-1,"",id);
    }
    if (kind == NodeKind.IndexExpression && this.mapIndex(id)) return this.runtime("Map.get",typeId,[this.mapReceiver(bindingChild(n,EdgeRole.Object),id),this.expression(bindingChild(n,EdgeRole.Index))],id,["runtime"]);
    if (kind == NodeKind.IndexExpression) return this.emit("load",typeId,[],this.rootPlace(id),-1,"",id);
    if (kind == NodeKind.MemberExpression) return this.memberValue(id,typeId);
    if (kind == NodeKind.TemplateLiteralExpression) {
      let values: number[] = []; for (const e of n.edges) if (e.role == EdgeRole.Parts) values.push(this.emit("constant",this.typeId("string",id),[],-1,-1,this.decodeTemplatePart(this.attributeOf(e.node,AttributeKind.Value)),e.node)); else if (e.role == EdgeRole.Expressions) { let part: number = this.readValue(this.expression(e.node),e.node); if (this.dynamics && this.isAny(this.valueType(part))) part = this.anyCall("text",this.typeId("string",id),[part],"",e.node); if (this.result.typeDefinitions[this.valueType(part)].kind == "Optional") part = this.runtime("builtin.String",this.typeId("string",id),[part],id,["runtime","opaque"]); values.push(this.convert(part,this.typeId("string",id),e.node)); }
      let result: number = values[0]; for (let at: number = 1; at < values.length; at = at+1) result = this.emit("binary",typeId,[result,values[at]],-1,-1,"+",id); return result;
    }
    if (kind == NodeKind.IdentifierExpression) return this.functionIdentifier(id,typeId);
    if (kind == NodeKind.ArrowFunctionExpression) return this.closureValue(this.module,id,this.result.types[typeId],id);
    if (kind == NodeKind.NamedArgumentExpression) return this.expression(bindingChild(n,EdgeRole.Value));
    if (kind == NodeKind.SatisfiesExpression) return this.expression(bindingChild(n,EdgeRole.Operand));
    if (kind == NodeKind.AsExpression && this.workerData(bindingChild(n,EdgeRole.Expression))) return this.runtime("worker.data",typeId,[],id,["runtime","read"]);
    if (kind == NodeKind.AsExpression) return this.convert(this.expression(bindingChild(n,EdgeRole.Expression)),typeId,id);
    if (kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "typeof" && this.dynamicTypeof(bindingChild(n,EdgeRole.Operand))) return this.typeofValue(id,bindingChild(n,EdgeRole.Operand),typeId);
    if (kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "typeof") {
      const result: number = this.emit("typeTag",typeId,[],-1,-1,"",id); const operand: number = bindingChild(n,EdgeRole.Operand); this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].signature = this.typeId(this.checked.files[this.module].types[operand],operand); return result;
    }
    // #240: yield* g entrega uno a uno los valores de g (otro generador o un array).
    if (kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "yield*") { this.yieldAll(bindingChild(n,EdgeRole.Operand),id); return -1; }
    // #240: yield v en un function*: entrega v (convertido al T de Generator<T>) y se suspende.
    if (kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "yield") {
      const returns: number = this.result.functions[this.currentFunction].returns; const element: number = this.result.typeDefinitions[returns].arguments[0];
      // Con Generator<T, N>, el yield vale Optional<N>: lo que pasó next(v).
      const sent: string = this.checked.files[this.module].types[id];
      return this.emit("yield",this.typeId(sent == "" || sent == "void" ? "void" : sent,id),[this.convert(this.readValue(this.expression(bindingChild(n,EdgeRole.Operand)),id),element,id)],-1,-1,"",id);
    }
    if (kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "void") { this.expression(bindingChild(n,EdgeRole.Operand)); return -1; }
    if (kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "value!") { const p: number = this.requiredPlace(id); if (p < 0) return -1; const stored: number = this.result.functions[this.currentFunction].places[p].typeId; return this.convert(this.emit(this.result.typeDefinitions[stored].resource ? "move" : "load",stored,[],p,-1,"",id),typeId,id); }
    if (kind == NodeKind.UnaryExpression && n.get(AttributeKind.Operator) == "!") return this.emit("unary",typeId,[this.truth(bindingChild(n,EdgeRole.Operand))],-1,-1,"!",id);
    if (kind == NodeKind.UnaryExpression) return this.emit("unary",typeId,[this.readValue(this.expression(bindingChild(n,EdgeRole.Operand)),id)],-1,-1,n.get(AttributeKind.Operator),id);
    if (kind == NodeKind.UpdateExpression) return this.update(id,typeId);
    if (kind == NodeKind.TernaryExpression) return this.conditional(id,bindingChild(n,EdgeRole.Condition),bindingChild(n,EdgeRole.ThenBranch),bindingChild(n,EdgeRole.ElseBranch),typeId,"");
    if (kind == NodeKind.BinaryExpression) {
      const op: string = n.get(AttributeKind.Operator); const left: number = bindingChild(n,EdgeRole.Left); const right: number = bindingChild(n,EdgeRole.Right);
      if (op == "&&" || op == "||") return this.logical(id,left,right,typeId,op);
      if (op == "??" && this.checked.files[this.module].signatures[id] == "!present") return this.convert(this.expression(left),typeId,id);
      if (op == "??") return this.coalesce(id,left,right,typeId);
      if (op == "in") return this.runtime("Map.has",typeId,[this.mapReceiver(right,id),this.expression(left)],id,["runtime"]);
      // x == undefined / x != undefined sobre un T | undefined (Optional<T>).
      if ((op == "==" || op == "!=") && this.isUndefined(left) != this.isUndefined(right)) {
        const other: number = this.isUndefined(left) ? right : left;
        let p: number = this.materialize(other); if (p < 0) p = this.optionalInput(other,id);
        // Con ===, null y undefined son distintos.
        if (this.result.nulls && n.get(AttributeKind.Form) != "loose" && !this.runtimeModule()) {
          const typeId: number = this.result.functions[this.currentFunction].places[p].typeId; const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[typeId]+">",id),[],p,-1,"constRef",id);
          const same: number = this.emit("isPresent",this.typeId("boolean",id),[view],-1,-1,this.attributeOf(other == left ? right : left,AttributeKind.Name) == "null" ? "?null" : "?undefined",id);
          return op == "==" ? same : this.emit("unary",this.typeId("boolean",id),[same],-1,-1,"!",id);
        }
        const present: number = this.optionalPresent(p,id);
        return op == "!=" ? present : this.emit("unary",typeId,[present],-1,-1,"!",id);
      }
      // r.kind === "ok": basta con mirar qué alternativa hay.
      if (["==","!=","===","!=="].includes(op)) {
        let member: number = left; let key: string = this.constantKey(right); if (key == "") { member = right; key = this.constantKey(left); }
        if (key != "") {
          const found: IrDiscriminant = this.discriminant(member);
          if (found.place >= 0) { const test: number = this.discriminate(found.place,found.choices,found.name,key,id); if (test >= 0) return op == "==" || op == "===" ? test : this.emit("unary",typeId,[test],-1,-1,"!",id);
            return this.binary(op,this.commonField(found.place,found.choices,found.name,this.typeId(memoryValue(this.checked.files[this.module].types[member]),member),id),this.expression(member == left ? right : left),typeId,id);
          }
        }
      }
      if (op == "instanceof" && this.settled(id) > 0) return this.emit("constant",typeId,[],-1,-1,"true",id);
      if (op == "instanceof") { const value: number = this.expression(left); const target: string = this.resolved(this.checked.files[this.module].types[right]); const result: number = this.emit("typeTest",typeId,[value],-1,-1,"",id); this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].signature = this.testedChoice(this.valueType(value),this.typeId(target.slice(6,target.length),id)); return result; }
      const a: number = this.widenLiteral(this.readValue(this.expression(left),left),id); const b: number = this.widenLiteral(this.readValue(this.expression(right),right),id);
      if (this.result.nulls && n.get(AttributeKind.Form) == "loose" && a >= 0 && b >= 0 && this.result.typeDefinitions[this.valueType(a)].kind == "Optional" && this.result.typeDefinitions[this.valueType(b)].kind == "Optional") { const same: number = this.looseEqual(a,b,id); return op == "==" ? same : this.emit("unary",typeId,[same],-1,-1,"!",id); }
      return this.binary(op,a,b,typeId,id);
    }
    if (kind == NodeKind.AssignmentExpression || kind == NodeKind.CompoundAssignmentExpression) {
      if (!this.refs && this.mapIndex(bindingChild(n,EdgeRole.Target))) { this.fail(id,"r[k] = v sobre un Record solo se admite como sentencia"); return -1; }
      const p: number = this.assignmentPlace(id); if (p < 0) return -1;
      return this.result.typeDefinitions[typeId].kind == "ref" ? this.emit("borrow",typeId,[],p,-1,"ref",id) : this.emit("load",typeId,[],p,-1,"",id);
    }
    if (kind == NodeKind.CallExpression && n.get(AttributeKind.Callee) == "" && n.get(AttributeKind.Optional) == "true" && genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[bindingChild(n,EdgeRole.Expression)]))) == "Optional") return this.optionalCallee(id,typeId);
    if (kind == NodeKind.CallExpression && n.get(AttributeKind.Callee) == "") return this.call(id,typeId,-1,this.readValue(this.expression(bindingChild(n,EdgeRole.Expression)),id));
    if (kind == NodeKind.CallExpression) return this.call(id,typeId);
    this.fail(id,"Operación sin contrato de lowering: "+nodeKindName(kind)); return -1;
  }
  // A destination (including every receiver/index expression) is evaluated once.
  // materialize() also uses this path when an assignment is itself a receiver.
  // Record<K, V> abierto es un Map: r[k] lee con get y r[k] = v escribe con set.
  mapIndex(id: number): boolean {
    if (this.kindOf(id) != NodeKind.IndexExpression) return false;
    return genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[this.childOf(id,EdgeRole.Object)]))) == "Map";
  }
  // El Map receptor prestado (sin copiarlo) cuando es un place.
  // Un place cuyo objeto no puede desaparecer mientras se usa, aunque otra función cambie el campo
  // del que salió: se guarda su referencia.
  held(place: number, id: number): number {
    if (!this.refs || place < 0) return place; const p = this.result.functions[this.currentFunction].places[place]; if (p.kind != "deref" || p.base < 0) return place;
    const base = this.result.functions[this.currentFunction].places[p.base]; if (!this.sharedKind(base.typeId) || (base.kind == "local" && base.global < 0 && this.symbols[p.base] < 0)) return place;
    const slot: number = this.local(-1,base.typeId,false,id); this.emit("store",-1,[this.holder(place,id)],slot,-1,"",id); return this.projection(slot,"deref",p.typeId,-1,-1,id);
  }
  // ¿Evaluar esto no puede cambiar ningún objeto?
  quiet(id: number): boolean {
    if ([NodeKind.CallExpression,NodeKind.MemberCallExpression,NodeKind.NewExpression,NodeKind.AwaitExpression,NodeKind.AssignmentExpression,NodeKind.CompoundAssignmentExpression,NodeKind.UpdateExpression].includes(this.kindOf(id))) return false;
    if (this.kindOf(id) == NodeKind.ArrowFunctionExpression) return true;
    for (const edge of this.node(id).edges) if (!this.quiet(edge.node)) return false; return true;
  }
  // El contenido de una expresión, sin su rc.
  bodyPlace(id: number): number {
    let p: number = this.materialize(id);
    while (p >= 0 && ["ref","constRef","ptr","constPtr","readonly","rc","constRc"].includes(this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId].kind)) p = this.projection(p,"deref",this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId].arguments[0],-1,-1,id);
    return p;
  }
  // Lo que da un for…of: el elemento tal como lo guarda el contenedor.
  elementOf(container: number, fallback: number, id: number): number {
    let shape = this.result.typeDefinitions[container]; while (["ref","constRef","readonly","rc","constRc"].includes(shape.kind)) shape = this.result.typeDefinitions[shape.arguments[0]];
    if (["array","Set","fixedArray","Generator"].includes(shape.kind)) return shape.arguments[0];
    return shape.kind == "Map" ? this.typeId("["+this.result.types[shape.arguments[0]]+","+this.result.types[shape.arguments[1]]+"]",id) : fallback;
  }
  mapReceiver(object: number, id: number): number {
    const mapType: string = memoryValue(this.resolved(this.checked.files[this.module].types[object]));
    if (this.purePlace(object)) {
      const element: number = this.typeId(mapType,id); const p: number = this.unwrappedPlace(object,element);
      if (p >= 0 && this.result.functions[this.currentFunction].places[p].typeId == element) return this.emit("borrow",this.typeId("constRef<"+mapType+">",id),[],p,-1,"constRef",id);
    }
    return this.expression(object);
  }
  // #232: el campo oculto #resto (un Map) de una interfaz con index signature, o -1.
  restFieldOf(object: number): number {
    const typeId: number = this.typeId(memoryValue(this.resolved(this.checked.files[this.module].types[object])),object); const shape = this.result.typeDefinitions[typeId];
    if (shape.kind != "record" && shape.kind != "interface") return -1;
    for (let at: number = 0; at < shape.names.length; at = at+1) if (shape.names[at] == "#resto") return at;
    return -1;
  }
  // o["campo"] con campo fijo: el nombre del campo; si no, "".
  restKey(id: number): string {
    if (this.kindOf(id) != NodeKind.IndexExpression || this.restFieldOf(this.childOf(id,EdgeRole.Object)) < 0) return "";
    const index = this.node(this.childOf(id,EdgeRole.Index)); if (index.kind != NodeKind.LiteralExpression || index.get(AttributeKind.LiteralType) != "string") return "";
    const typeId: number = this.typeId(memoryValue(this.resolved(this.checked.files[this.module].types[this.childOf(id,EdgeRole.Object)])),id); const shape = this.result.typeDefinitions[typeId];
    for (const name of shape.names) if (name == index.get(AttributeKind.Value) && name != "#resto") return name;
    return "";
  }
  restIndex(id: number): boolean { return this.kindOf(id) == NodeKind.IndexExpression && this.restFieldOf(this.childOf(id,EdgeRole.Object)) >= 0 && this.restKey(id) == ""; }
  restPlace(object: number, id: number): number {
    let p: number = this.rootPlace(object); let count: number = 0;
    while (p >= 0 && count < 8 && ["ref","constRef","ptr","constPtr","readonly","rc","constRc"].includes(this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId].kind)) { const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId]; p = this.projection(p,"deref",shape.arguments[0],-1,-1,id); count = count+1; }
    const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId]; const field: number = this.restFieldOf(object);
    return this.projection(p,"field",shape.fields[field],-1,field,id);
  }
  assignmentPlace(id: number): number {
    const n = this.node(id); const target: number = bindingChild(n,EdgeRole.Target); if (this.dynamics) { const done: number = this.anyAssignment(id); if (done != -2) return done; }
    if (this.restIndex(target)) {
      const map: number = this.restPlace(this.childOf(target,EdgeRole.Object),id); const mapType: string = this.result.types[this.result.functions[this.currentFunction].places[map].typeId];
      const key: number = this.expression(this.childOf(target,EdgeRole.Index));
      const value: number = this.convert(this.readValue(this.expression(bindingChild(n,EdgeRole.Value)),id),this.typeId(genericArguments(mapType)[1],id),id);
      this.runtime("Map.set",this.typeId("void",id),[this.emit("address",this.typeId("ref<"+mapType+">",id),[],map,-1,"",id),key,value],id,["runtime","mutate"]); return map;
    }
    if (this.mapIndex(target)) {
      const object: number = this.childOf(target,EdgeRole.Object); const mapType: string = memoryValue(this.resolved(this.checked.files[this.module].types[object]));
      const key: number = this.expression(this.childOf(target,EdgeRole.Index));
      let value: number = this.convert(this.readValue(this.expression(bindingChild(n,EdgeRole.Value)),id),this.typeId(genericArguments(mapType)[1],id),id);
      // (r[k] = v) como expresión vale v: compartido, es el mismo objeto que queda dentro.
      let held: number = -1; if (this.refs) { held = this.local(-1,this.valueType(value),false,id); this.emit("store",-1,[value],held,-1,"",id); this.track(held); value = this.emit("load",this.result.functions[this.currentFunction].places[held].typeId,[],held,-1,"",id); }
      const p: number = this.unwrappedPlace(object,this.typeId(mapType,id)); if (p < 0) { this.fail(id,"Record sin place modificable"); return -1; }
      this.runtime("Map.set",this.typeId("void",id),[this.emit("address",this.typeId("ref<"+mapType+">",id),[],p,-1,"",id),key,value],id,["runtime","mutate"]); return held >= 0 ? held : p;
    }
    let p: number = this.rootPlace(target); if (p < 0) return -1;
    const originalType: number = this.result.functions[this.currentFunction].places[p].typeId;
    if (this.result.typeDefinitions[originalType].kind == "ref") p = this.projection(p,"deref",this.result.typeDefinitions[originalType].arguments[0],-1,-1,target);
    const pt: number = this.result.functions[this.currentFunction].places[p].typeId; let previous: number = -1;
    if (n.kind == NodeKind.CompoundAssignmentExpression) previous = this.emit("load",pt,[],p,-1,"",target);
    let value: number = this.readValue(this.expression(bindingChild(n,EdgeRole.Value)),id);
    if (n.kind == NodeKind.CompoundAssignmentExpression) { const op: string = n.get(AttributeKind.Operator); value = this.binary(op.slice(0,op.length-1),previous,value,pt,id); }
    value = this.convert(value,pt,id); this.emit("store",-1,[value],p,-1,"",id); this.storeCommon(p,value,target); return p;
  }
  update(id: number, typeId: number): number {
    const n = this.node(id); const target: number = bindingChild(n,EdgeRole.Target);
    let p: number = this.rootPlace(target); if (p < 0) return -1;
    const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId];
    if (shape.kind == "ref") p = this.projection(p,"deref",shape.arguments[0],-1,-1,target);
    const previous: number = this.emit("load",typeId,[],p,-1,"",target);
    const one: number = this.emit("constant",typeId,[],-1,-1,"1",id);
    const value: number = this.convert(this.binary(n.get(AttributeKind.Operator) == "++" ? "+" : "-",previous,one,typeId,id),typeId,id);
    this.emit("store",-1,[value],p,-1,"",id); this.storeCommon(p,value,target);
    return n.get(AttributeKind.Prefix) == "true" ? value : previous;
  }
  // ¿Se puede prestar `id` antes de bifurcar? Solo una variable o un campo con su tipo
  // declarado: uno estrechado por la condición (a != undefined ? a : z) puede no existir aún.
  stablePlace(id: number): boolean {
    const kind: NodeKind = this.kindOf(id); let symbol: number = -1;
    if (kind == NodeKind.IdentifierExpression) symbol = this.reference(id);
    else if (kind == NodeKind.MemberExpression && !this.chainCall(id) && this.attributeOf(id,AttributeKind.Optional) != "true" && this.stablePlace(bindingChild(this.node(id),EdgeRole.Object))) symbol = this.checked.files[this.module].members[id];
    return symbol >= 0 && localValue(this.binding.symbols[symbol].kind) && memoryValue(this.checked.symbolTypes[symbol]) == memoryValue(this.checked.files[this.module].types[id]);
  }
  // f(c ? a : b) con un parámetro constRef<T> (estatic_ts#503). Un préstamo hecho dentro de
  // una rama no vale en la unión: entre variables se prestan las dos antes de bifurcar (sin
  // copiar); si una rama crea un valor, se elige el valor y se presta ese temporal.
  borrowedConditional(id: number, condition: number, yes: number, no: number, typeId: number): number {
    const formal: string = this.result.types[typeId];
    if (!this.stablePlace(yes) || !this.stablePlace(no)) {
      const chosen: number = this.conditional(id,condition,yes,no,this.result.typeDefinitions[typeId].arguments[0],"");
      const held: number = this.local(-1,this.valueType(chosen),false,id); this.emit("store",-1,[chosen],held,-1,"",id); this.track(held);
      return this.emit("borrow",typeId,[],held,-1,"constRef",id);
    }
    const value: number = this.expression(condition);
    const left: number = this.argumentValue(yes,formal); const right: number = this.argumentValue(no,formal);
    const p: number = this.local(-1,typeId,false,id); const a: number = this.newBlock(id); const b: number = this.newBlock(id); const join: number = this.newBlock(id);
    this.terminate("branch",value,[a,b],id);
    this.block = a; this.emit("store",-1,[left],p,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = b; this.emit("store",-1,[right],p,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = join; return this.emit("load",typeId,[],p,-1,"",id);
  }
  // Un ternario anidado en otro que elige un valor también elige el valor, no un préstamo.
  branchValue(id: number, typeId: number): number {
    const n = this.node(id); if (n.kind != NodeKind.TernaryExpression || this.result.typeDefinitions[typeId].kind == "constRef" || memoryMode(this.checked.files[this.module].types[id]) != "constRef") return this.expression(id);
    return this.conditional(id,bindingChild(n,EdgeRole.Condition),bindingChild(n,EdgeRole.ThenBranch),bindingChild(n,EdgeRole.ElseBranch),typeId,"");
  }
  // if (x) mira la variable, aunque el tipo diga que tiene valor: otra función pudo quitárselo.
  declaredPlace(p: number): number {
    if (!this.refs || p < 0) return p; const place = this.result.functions[this.currentFunction].places[p]; if (place.kind != "checkedView" || place.base < 0) return p;
    return this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place.base].typeId].kind == "Optional" ? place.base : p;
  }
  // El valor de una condición: true o false según las reglas de JavaScript.
  truth(id: number): number {
    if (this.dyn(id)) return this.anyPure("truthy",this.typeId("boolean",id),[this.anyValue(id)],"",id);
    if (memoryValue(this.resolved(this.checked.files[this.module].types[id])) == "boolean" && !(this.refs && [NodeKind.IdentifierExpression,NodeKind.MemberExpression].includes(this.kindOf(id)) && this.attributeOf(id,AttributeKind.Optional) != "true")) return this.readValue(this.expression(id),id);
    const p: number = this.declaredPlace(this.materialize(id)); return p < 0 ? -1 : this.truthyPlace(p,id);
  }
  // Tipos cuyos valores nunca son falsos: objetos, arrays, funciones…
  alwaysTrue(typeId: number): boolean {
    const shape = this.result.typeDefinitions[typeId]; if (["ref","constRef","readonly"].includes(shape.kind)) return this.alwaysTrue(shape.arguments[0]);
    if (shape.kind == "sum") { for (const part of shape.arguments) if (!this.alwaysTrue(part)) return false; return true; }
    return !["scalar","literal","enum","Optional"].includes(shape.kind) || this.result.types[typeId] == "symbol";
  }
  truthyPlace(p: number, id: number): number {
    const answer: number = this.typeId("boolean",id); const typeId: number = this.result.functions[this.currentFunction].places[p].typeId; const shape = this.result.typeDefinitions[typeId]; const text: string = this.result.types[typeId];
    if (shape.kind == "any") return this.anyPure("truthy",answer,[this.emit("load",typeId,[],p,-1,"",id)],"",id);
    if (["ref","constRef","readonly"].includes(shape.kind)) return this.truthyPlace(this.projection(p,"deref",shape.arguments[0],-1,-1,id),id);
    if (this.alwaysTrue(typeId)) return this.emit("constant",answer,[],-1,-1,"true",id);
    if (shape.kind == "Optional") {
      const present: number = this.optionalPresent(p,id); if (this.alwaysTrue(shape.arguments[0])) return present;
      const result: number = this.local(-1,answer,false,id); const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",present,[yes,no],id);
      this.block = yes; this.emit("store",-1,[this.truthyPlace(this.projection(p,"checkedView",shape.arguments[0],-1,-1,id),id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
      this.block = no; this.emit("store",-1,[this.emit("constant",answer,[],-1,-1,"false",id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
      this.block = join; return this.emit("load",answer,[],result,-1,"",id);
    }
    if (shape.kind == "sum") {
      const result: number = this.local(-1,answer,false,id); const join: number = this.newBlock(id);
      for (let at: number = 0; at < shape.arguments.length; at = at+1) {
        let next: number = -1; if (at < shape.arguments.length - 1) { const yes: number = this.newBlock(id); next = this.newBlock(id); this.terminate("branch",this.typeTest(p,shape.arguments[at],id),[yes,next],id); this.block = yes; }
        this.emit("store",-1,[this.truthyPlace(this.projection(p,"checkedView",shape.arguments[at],-1,-1,id),id)],result,-1,"",id); this.terminate("jump",-1,[join],id); if (next >= 0) this.block = next;
      }
      this.block = join; return this.emit("load",answer,[],result,-1,"",id);
    }
    if (text == "string" || (shape.kind == "literal" && this.result.types[shape.discriminatorType] == "string")) {
      const plain: number = this.typeId("string",id); const count: number = this.typeId("number",id); let size: number = -1;
      if (text == "string") size = this.emit("property",count,[this.emit("borrow",this.typeId("constRef<string>",id),[],p,-1,"constRef",id)],-1,-1,"length",id);
      else size = this.emit("property",count,[this.convert(this.emit("load",typeId,[],p,-1,"",id),plain,id)],-1,-1,"length",id);
      return this.emit("binary",answer,[size,this.emit("constant",count,[],-1,-1,"0",id)],-1,-1,"!=",id);
    }
    let value: number = this.emit("load",typeId,[],p,-1,"",id); let plain: number = typeId;
    if (shape.kind == "enum") plain = shape.arguments[0]; if (shape.kind == "literal") plain = shape.discriminatorType;
    if (plain != typeId) { value = this.convert(value,plain,id); const copy: number = this.local(-1,plain,false,id); this.emit("store",-1,[value],copy,-1,"",id); return this.truthyPlace(copy,id); }
    if (text == "boolean") return value;
    const zero: number = this.emit("constant",typeId,[],-1,-1,"0",id);
    if (irNumericKind(text) != "float") return this.emit("binary",answer,[value,zero],-1,-1,"!=",id);
    // NaN tampoco cuenta: no es mayor ni menor que cero.
    return this.emit("binary",answer,[this.emit("binary",answer,[value,zero],-1,-1,">",id),this.emit("binary",answer,[value,zero],-1,-1,"<",id)],-1,-1,"!=",id);
  }
  // a && b y a || b como valor: el operando que decide, no un boolean.
  logical(id: number, left: number, right: number, typeId: number, op: string): number {
    if (this.result.types[typeId] == "boolean") {
      const result: number = this.local(-1,typeId,false,id); const more: number = this.newBlock(id); const join: number = this.newBlock(id);
      const first: number = this.truth(left); this.emit("store",-1,[first],result,-1,"",id); this.terminate("branch",first,op == "&&" ? [more,join] : [join,more],id);
      this.block = more; this.emit("store",-1,[this.truth(right)],result,-1,"",id); if (this.open()) this.terminate("jump",-1,[join],id);
      this.block = join; this.track(result); return this.emit("load",typeId,[],result,-1,"",id);
    }
    const input: number = this.materialize(left); const inputType: number = this.result.functions[this.currentFunction].places[input].typeId;
    const result: number = this.result.types[typeId] == "void" ? -1 : this.local(-1,typeId,false,id); if (result >= 0) this.track(result);
    const more: number = this.newBlock(id); const done: number = this.newBlock(id); const join: number = this.newBlock(id);
    this.terminate("branch",this.truthyPlace(this.declaredPlace(input),id),op == "&&" ? [more,done] : [done,more],id);
    this.block = more; const value: number = this.branchValue(right,typeId); if (this.open()) { if (result >= 0) this.emit("store",-1,[this.convert(value,typeId,id)],result,-1,"",id); this.terminate("jump",-1,[join],id); }
    this.block = done; if (result >= 0) this.keepOperand(input,inputType,typeId,result,id); if (this.open()) this.terminate("jump",-1,[join],id);
    this.block = join; return result < 0 ? -1 : this.emit("load",typeId,[],result,-1,"",id);
  }
  // Guarda en `result` el operando de la izquierda, con el tipo del conjunto.
  keepOperand(p: number, from: number, to: number, result: number, id: number): void {
    const shape = this.result.typeDefinitions[from]; const target = this.result.typeDefinitions[to];
    if (from == to) { this.emit("store",-1,[this.emit("load",from,[],p,-1,"",id)],result,-1,"",id); return; }
    if (this.isAny(from) || this.isAny(to)) { this.emit("store",-1,[this.convert(this.emit("load",from,[],p,-1,"",id),to,id)],result,-1,"",id); return; }
    if (["ref","constRef","readonly"].includes(shape.kind)) { this.keepOperand(this.projection(p,"deref",shape.arguments[0],-1,-1,id),shape.arguments[0],to,result,id); return; }
    if (shape.kind == "Optional") {
      const inner: number = shape.arguments[0]; const present: number = this.optionalPresent(p,id); const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id);
      this.terminate("branch",present,[yes,no],id);
      this.block = yes; this.keepOperand(this.projection(p,"checkedView",inner,-1,-1,id),inner,to,result,id); if (this.open()) this.terminate("jump",-1,[join],id);
      this.block = no; if (target.kind == "Optional") { this.emit("store",-1,[this.emptyFrom(p,to,id)],result,-1,"",id); this.terminate("jump",-1,[join],id); } else this.terminate("trap",-1,[],id);
      this.block = join; return;
    }
    const wanted: number = target.kind == "Optional" ? target.arguments[0] : to; const wide = this.result.typeDefinitions[wanted];
    // Un objeto nunca es falso: esa rama no se alcanza y su tipo no está en el resultado.
    if (shape.kind != "sum" && from != wanted && !(wide.kind == "sum" && wide.arguments.includes(from)) && !["scalar","literal","enum"].includes(shape.kind)) { this.terminate("trap",-1,[],id); return; }
    if (["scalar","literal","enum"].includes(shape.kind) && !irAssignable(this.result,from,wanted,0)) { this.terminate("trap",-1,[],id); return; }
    if (shape.kind == "sum" && wide.kind != "sum") {
      const join: number = this.newBlock(id);
      for (const part of shape.arguments) {
        const yes: number = this.newBlock(id); const next: number = this.newBlock(id); this.terminate("branch",this.typeTest(p,part,id),[yes,next],id);
        this.block = yes; this.keepOperand(this.projection(p,"checkedView",part,-1,-1,id),part,to,result,id); if (this.open()) this.terminate("jump",-1,[join],id); this.block = next;
      }
      this.terminate("trap",-1,[],id); this.block = join; return;
    }
    this.emit("store",-1,[this.convert(this.convert(this.emit("load",from,[],p,-1,"",id),wanted,id),to,id)],result,-1,"",id);
  }
  // valor!: el place de lo que hay dentro, tras comprobar que está.
  requiredPlace(id: number): number {
    return this.presentPlace(this.materialize(bindingChild(this.node(id),EdgeRole.Operand)),"No hay valor: '!' sobre undefined",id);
  }
  presentPlace(p: number, message: string, id: number): number {
    if (p < 0) return p; let place: number = p;
    let shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place].typeId];
    if (["ref","constRef","readonly"].includes(shape.kind)) { place = this.projection(place,"deref",shape.arguments[0],-1,-1,id); shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place].typeId]; }
    if (shape.kind != "Optional") return p;
    const source = this.source(id); const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[this.result.functions[this.currentFunction].places[place].typeId]+">",id),[],place,-1,"constRef",id);
    const present: number = this.emit("isPresent",this.typeId("boolean",id),[view],-1,-1,message + " en " + source.file.slice(source.file.lastIndexOf("/")+1,source.file.length) + ":" + numberToString(this.node(id).start.line),id);
    const yes: number = this.newBlock(id); const no: number = this.newBlock(id); this.terminate("branch",present,[yes,no],id); this.block = no; this.terminate("trap",-1,[],id); this.block = yes;
    return this.projection(place,"checkedView",shape.arguments[0],-1,-1,id);
  }
  // Guarda el valor de una rama y sigue; una rama de tipo never (c ? fallar() : n) no vuelve.
  settleBranch(value: number, typeId: number, result: number, join: number, id: number): void {
    if (result >= 0 && value < 0) { this.terminate("unreachable",-1,[],id); return; }
    if (result >= 0) this.emit("store",-1,[this.convert(value,typeId,id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
  }
  // Condición que el tipo ya decide (e instanceof Error con e: Error): 1 cierta, -1 falsa, 0 no se sabe.
  // La otra rama no se baja: allí la variable no tiene tipo.
  settled(id: number): number {
    if (id < 0) return 0; const n = this.node(id); const op: string = n.get(AttributeKind.Operator);
    if (n.kind == NodeKind.LiteralExpression && n.get(AttributeKind.LiteralType) == "boolean") return n.get(AttributeKind.Value) == "true" ? 1 : -1;
    const mIdx: number = getMetaNodeIndex(this.checked.files[this.module],id);
    if (mIdx >= 0) {
      const meta = this.checked.files[this.module].metaNodes[mIdx];
      if (meta.kind == "bool") return meta.boolValue ? 1 : -1;
      if (meta.kind == "isSameType") return memoryValue(this.resolved(meta.typeExpr)) == memoryValue(this.resolved(meta.typeExprB)) ? 1 : -1;
    }
    if (n.kind == NodeKind.UnaryExpression && op == "!") return -this.settled(bindingChild(n,EdgeRole.Operand));
    if (n.kind != NodeKind.BinaryExpression) return 0; const right: number = bindingChild(n,EdgeRole.Right); const left: number = bindingChild(n,EdgeRole.Left);
    if (op == "&&" || op == "||") { const first: number = this.settled(left); return first == (op == "&&" ? -1 : 1) ? first : first == 0 ? 0 : this.settled(right); }
    if (op != "instanceof" || this.kindOf(left) != NodeKind.IdentifierExpression || this.dyn(left)) return 0;
    const target: string = this.checked.files[this.module].types[right]; const symbol: number = canonicalSymbol(target.slice(6,target.length));
    return symbol >= 0 && this.binding.symbols[symbol].kind == "InterfaceDeclaration" ? 1 : 0;
  }
  conditional(id: number, condition: number, yes: number, no: number, typeId: number, logical: string): number {
    if (logical == "" && this.result.typeDefinitions[typeId].kind == "constRef") return this.borrowedConditional(id,condition,yes,no,typeId);
    if (this.settled(condition) != 0) { const chosen: number = this.settled(condition) > 0 ? yes : no; const kept: number = this.expression(chosen); return kept < 0 ? kept : this.convert(kept,typeId,id); }
    const value: number = this.truth(condition);
    // Void branches have effects but no value to store at the join.
    const p: number = this.result.types[typeId] == "void" ? -1 : this.local(-1,typeId,false,id);
    const a: number = this.newBlock(id); const b: number = this.newBlock(id); const join: number = this.newBlock(id);
    this.terminate("branch",value,[a,b],id);
    this.block = a;
    const left: number = logical == "||" ? value : this.branchValue(yes,typeId);
    this.settleBranch(left,typeId,p,join,id);
    this.block = b;
    const right: number = logical == "&&" ? value : this.branchValue(logical == "||" ? yes : no,typeId);
    this.settleBranch(right,typeId,p,join,id);
    this.block = join; if (p < 0) return -1;
    this.track(p); return this.emit(this.result.typeDefinitions[typeId].resource ? "move" : "load",typeId,[],p,-1,"",id);
  }
  ensureFunction(owner: number, id: number, wanted: string, receiver: string = "", constReceiver: boolean = true, explicitArgs: string[] = []): number {
    const previousModule: number = this.module; const previousFunction: number = this.currentFunction;
    let signature: string = this.resolved(wanted); this.module = owner; if (receiver != "") receiver = this.tree.owner(receiver,owner,id);
    const n = this.node(id); const pattern: string = this.checked.files[owner].types[id];
    // Un dispatch de interfaz conserva el receptor mutable: la llamada
    // polimorfica entrega un handle que el runtime resuelve.
    const receiverMode: string = receiver != "" && constReceiver && n.get(AttributeKind.Name) != "constructor" && this.readonlyReceiver(owner,id) ? "constRef" : "ref";
    // Una clase de un módulo con --ref-objects vive siempre en un rc: `this` se puede guardar o devolver.
    const receiverText: string = receiver == "" ? "" : (this.refs && this.refClass(memoryValue(receiver)) ? "rc" : receiverMode)+"<"+memoryValue(receiver)+">";
    let from: string[] = []; let to: string[] = [];
    if (previousFunction >= 0) { from = this.result.functions[previousFunction].substitutionFrom; to = this.result.functions[previousFunction].substitutionTo; }
    for (let context: number = 0; context < this.contextFrom.length; context = context+1) {
      let found: number = -1; for (let at: number = 0; at < from.length; at = at+1) if (from[at] == this.contextFrom[context]) found = at;
      if (found >= 0) to[found] = this.contextTo[context]; else { from.push(this.contextFrom[context]); to.push(this.contextTo[context]); }
    }
    if (receiver != "") {
      const classId: number = canonicalSymbol(memoryValue(receiver));
      if (classId >= 0) {
        const classSymbol = this.binding.symbols[classId]; const declaration = this.graph.modules[classSymbol.module].cached.result.ast.nodes[classSymbol.node]; const actuals: string[] = genericArguments(memoryValue(receiver)); let at: number = 0;
        for (const e of declaration.edges) if (e.role == EdgeRole.TypeParameters && at < actuals.length) {
          // Un método que se llama a sí mismo ya trae su T: se cambia, no se repite (cada llamada sería otra instancia, sin fin).
          const token: string = "@"+numberToString(this.binding.files[classSymbol.module].declarations[e.node]); let known: number = -1; for (let p: number = 0; p < from.length; p = p+1) if (from[p] == token && known < 0) known = p;
          if (known < 0) { from.push(token); to.push(actuals[at]); } else to[known] = actuals[at]; at = at+1;
        }
      }
    }
    let tpIdx: number = 0;
    for (const e of n.edges) if (e.role == EdgeRole.TypeParameters) {
      const token: string = "@"+numberToString(this.binding.files[owner].declarations[e.node]); let inferred: string = resourceSubstitution(pattern,signature,token);
      if ((inferred == "" || inferred == "!conflicting-inference") && tpIdx < explicitArgs.length && explicitArgs[tpIdx] != "") inferred = explicitArgs[tpIdx];
      tpIdx = tpIdx + 1;
      if (inferred == "" || inferred == "!conflicting-inference") { this.fail(id,"Instancia genérica sin sustitución concreta: "+token); }
      else { let at: number = -1; for (let p: number = 0; p < from.length; p = p+1) if (from[p] == token) at = p; if (at < 0) { from.push(token); to.push(inferred); } else to[at] = inferred; }
    }
    for (let f: number = 0; f < this.functionNodes.length; f = f+1) if (this.functionNodes[f] == id && this.functionModules[f] == owner && this.result.functions[f].signature == signature && this.result.functions[f].substitutionFrom.join(",") == from.join(",") && this.result.functions[f].substitutionTo.join(",") == to.join(",") && (receiver == "" ? this.result.functions[f].receiverType == -1 : this.result.functions[f].receiverType >= 0 && this.result.types[this.result.functions[f].receiverType] == receiverText)) { this.module = previousModule; return f; }
    const symbol: number = this.binding.files[owner].declarations[id];
    let f: rc<IrFunction> = new IrFunction(n.get(AttributeKind.Name),symbol >= 0 ? this.checked.symbolIds[symbol] : this.checked.moduleRecords[owner].id+":closure:"+numberToString(id),-1,this.source(id));
    f.signature = signature; f.substitutionFrom = from; f.substitutionTo = to;
    const index: number = this.result.functions.length; this.result.functions.push(f); this.functionModules.push(owner); this.functionNodes.push(id); this.currentFunction = index;
    // #236: una función que devuelve never es void en el IR; el final de su cuerpo es unreachable.
    if (functionReturn(signature) == "never") this.neverFunctions.push(index);
    this.result.functions[index].returns = this.typeId(functionReturn(signature) == "never" ? "void" : functionReturn(signature),id); this.result.functions[index].bodyReturns = this.result.functions[index].returns;
    this.result.functions[index].asynchronous = n.get(AttributeKind.Async) == "true" || n.get(AttributeKind.IsAsync) == "true";
    if (this.result.functions[index].asynchronous && genericBase(functionReturn(signature)) == "Promise") this.result.functions[index].bodyReturns = this.typeId(genericArguments(functionReturn(signature))[0],id);
    // #240: un function* devuelve Generator<T>; su cuerpo termina sin valor.
    if (n.get(AttributeKind.Generator) == "true") { this.result.functions[index].generator = true; this.result.functions[index].bodyReturns = this.typeId("void",id); }
    for (let p: number = 0; p < functionParams(signature).length; p = p+1) { let parameter: string = functionParams(signature)[p]; if (parameter.startsWith("...")) parameter = parameter.slice(3,parameter.length); { const pendingPush = this.typeId(parameter,id); this.result.functions[index].parameterTypes.push(pendingPush); } }
    if (receiver != "") { this.result.functions[index].receiverType = this.typeId(receiverText,id); this.result.functions[index].parameterTypes = [this.result.functions[index].receiverType].concat(this.result.functions[index].parameterTypes); }
    for (const capture of this.checked.captures) if (capture.module == owner && capture.closure == id && !this.globalSymbols.includes(capture.symbol)) {
      const captured = this.binding.symbols[capture.symbol]; if (captured.kind == "FunctionDeclaration") continue;
      this.result.functions[index].captureSymbols.push(this.checked.symbolIds[capture.symbol]);
      { const pendingPush = this.typeId(this.checked.symbolTypes[capture.symbol],id); this.result.functions[index].captureTypes.push(pendingPush); }
      this.result.functions[index].captureModes.push(capture.mode == "scoped" ? "shared" : capture.mode);
    }
    this.module = previousModule; this.currentFunction = previousFunction; return index;
  }
  refClass(text: string): boolean { const symbol: number = canonicalSymbol(text); return symbol >= 0 && this.binding.symbols[symbol].module >= 0 && this.graph.modules[this.binding.symbols[symbol].module].refObjects; }
  closureValue(owner: number, id: number, signature: string, source: number): number {
    const callee: number = this.ensureFunction(owner,id,signature); let captures: number[] = [];
    for (let at: number = 0; at < this.result.functions[callee].captureSymbols.length; at = at+1) {
      if (this.result.functions[callee].captureModes[at] == "self") continue;
      let symbol: number = -1; for (let s: number = 0; s < this.checked.symbolIds.length; s = s+1) if (this.checked.symbolIds[s] == this.result.functions[callee].captureSymbols[at]) symbol = s;
      const typeId: number = this.result.functions[callee].captureTypes[at]; let argument: number = -1;
      if (this.result.functions[callee].captureModes[at] == "value") for (let a: number = this.argumentSymbols.length-1; a >= 0; a = a-1) if (this.argumentSymbols[a] == symbol && argument < 0) argument = this.argumentValues[a];
      if (argument >= 0) { captures.push(this.convert(argument,typeId,source)); continue; }
      let p: number = this.place(symbol,source);
      if (p >= 0 && this.result.functions[this.currentFunction].places[p].typeId != typeId) { const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId]; if (["ptr","constPtr","ref","constRef","readonly","rc","constRc"].includes(shape.kind) && shape.arguments[0] == typeId) p = this.projection(p,"deref",typeId,-1,-1,source); }
      captures.push(this.result.functions[callee].captureModes[at] == "shared" ? this.emit("share",this.typeId("ref<"+this.result.types[typeId]+">",source),[],p,-1,"",source) : this.result.functions[callee].captureModes[at] == "reference" ? this.emit("address",this.typeId("ref<"+this.result.types[typeId]+">",source),[],p,-1,"",source) : this.emit("load",typeId,[],p,-1,"",source));
    }
    return this.emit("closure",this.typeId(signature,source),captures,-1,callee,"",source);
  }
  functionIdentifier(id: number, typeId: number): number {
    const symbol: number = this.reference(id);
    for (let at: number = this.argumentSymbols.length-1; at >= 0; at = at-1) if (this.argumentSymbols[at] == symbol) return this.argumentValues[at];
    if (symbol >= 0 && this.binding.symbols[symbol].kind == "FunctionDeclaration") {
      const item = this.binding.symbols[symbol]; const selected: number = this.checked.files[this.module].selected[id];
      return this.closureValue(item.module,selected >= 0 ? selected : item.node,this.result.types[typeId],id);
    }
    // El global console usado como valor (const salida = console).
    if (symbol >= 0 && this.binding.symbols[symbol].module < 0 && this.binding.symbols[symbol].name == "console") return this.runtime("builtin.console",typeId,[],id,["runtime","read"]);
    let p: number = this.place(symbol,id);
    if (this.dynamics && p >= 0 && this.isAny(this.result.functions[this.currentFunction].places[p].typeId)) return this.convert(this.emit("load",this.anyId(id),[],p,-1,"",id),typeId,id);
    if (this.dynamics && p >= 0 && ["ref","constRef"].includes(this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId].kind) && !this.isAny(typeId)) { const loose: number = this.anyPlace(p,id); if (loose >= 0 && !["ref","constRef"].includes(this.result.typeDefinitions[typeId].kind)) return this.convert(this.emit("load",this.anyId(id),[],loose,-1,"",id),typeId,id); }
    if (p >= 0 && this.result.functions[this.currentFunction].places[p].typeId != typeId && this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId].kind == "ref") p = this.projection(p,"deref",typeId,-1,-1,id);
    // Un T | undefined ya comprobado (x != undefined) se lee como T.
    if (p >= 0 && this.narrowedOptional(this.result.functions[this.currentFunction].places[p].typeId,typeId)) p = this.projection(p,"checkedView",typeId,-1,-1,id);
    else if (p >= 0) {
      const mode: string = this.result.typeDefinitions[typeId].kind; const outer = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId];
      if (["ref","constRef"].includes(mode) && outer.kind == mode && this.result.functions[this.currentFunction].places[p].typeId != typeId && this.result.typeDefinitions[outer.arguments[0]].kind == "sum") {
        const inner: number = this.result.typeDefinitions[typeId].arguments[0]; const seen: number = this.exactView(this.sumView(this.projection(p,"deref",outer.arguments[0],-1,-1,id),inner,id),inner,id); return this.emit("borrow",typeId,[],seen,-1,mode,id);
      }
      p = this.optionalUnionView(p,typeId,id);
    }
    const stored: number = this.result.functions[this.currentFunction].places[p].typeId; return this.convert(this.emit("load",stored,[],p,-1,"",id),typeId,id);
  }
  call(id: number, typeId: number, receiver: number = -1, indirect: number = -1, target: number = -1, targetModule: number = -1): number {
    const n = this.node(id); const callingModule: number = this.module; const selected: number = target >= 0 ? target : this.checked.files[callingModule].selected[id]; const owner: number = target >= 0 ? targetModule : this.checked.files[callingModule].selectedModules[id];
    const symbol: number = this.reference(id);
    if (symbol >= 0 && (this.binding.symbols[symbol].module) < 0 && this.binding.symbols[symbol].name == "match") return this.matchExpression(id,typeId);
    // A("z") en vez de E.A("z") (estatic_ts#495).
    if (symbol >= 0 && target < 0 && this.binding.symbols[symbol].kind == "UnionVariant") return this.unionConstructor(id,typeId);
    // Number(x), String(x) y Boolean(x); Number también con import Number from "estatic:number".
    if (symbol >= 0 && target < 0 && indirect < 0 && selected < 0 && n.kind == NodeKind.CallExpression && (this.binding.symbols[symbol].module < 0 ? ["Number","String","Boolean"].includes(this.binding.symbols[symbol].name) : n.get(AttributeKind.Callee) != "" && this.binding.symbols[symbol].kind == "ClassDeclaration" && this.binding.symbols[symbol].name == "Number")) return this.primitiveConversion(id,this.binding.symbols[symbol].name,typeId);
    if (symbol >= 0 && (this.binding.symbols[symbol].module) < 0 && ["move","ref","constRef"].includes(this.binding.symbols[symbol].name)) return this.memoryBuiltin(id,this.binding.symbols[symbol].name,typeId);
    let intrinsic: string = ""; let callable: number = -1; let callee: number = -1;
    const signature: string = this.resolved(this.checked.files[callingModule].signatures[id]);
    let escape: boolean = false;
    if (selected >= 0) for (const e of this.graph.modules[owner].cached.result.ast.nodes[selected].edges) if (e.role == EdgeRole.Decorators && this.graph.modules[owner].cached.result.ast.nodes[e.node].get(AttributeKind.Name) == "cppgen") escape = true;
    if (indirect >= 0) callable = indirect;
    else if (selected >= 0) {
      let explicitArgs: string[] = [];
      if (this.checked.files[callingModule].typeArgs.size > 0) {
        const found: Optional<string[]> = this.checked.files[callingModule].typeArgs.get(id);
        if (found.isPresent()) for (const item of found.value()) explicitArgs.push(this.resolved(item));
      }
      callee = this.ensureFunction(owner,selected,escape ? "("+functionParams(signature).join(",")+")=>string" : signature,receiver >= 0 ? this.result.types[this.result.functions[this.currentFunction].places[receiver].typeId] : "",true,explicitArgs);
    }
    else if (symbol >= 0 && this.binding.symbols[symbol].module >= 0) {
      const wanted: number = this.typeId(signature,id); let p: number = this.place(symbol,id); const stored: number = this.result.functions[this.currentFunction].places[p].typeId;
      if (["ref","constRef"].includes(this.result.typeDefinitions[stored].kind) && this.result.typeDefinitions[this.result.typeDefinitions[stored].arguments[0]].kind == "Optional") p = this.projection(p,"deref",this.result.typeDefinitions[stored].arguments[0],-1,-1,id);
      // Un callback opcional ya comprobado se llama por lo que contiene.
      p = this.presentView(p,wanted,id); callable = this.emit("load",this.result.functions[this.currentFunction].places[p].typeId,[],p,-1,"",id); if (this.dynamics && this.isAny(this.valueType(callable))) callable = this.convert(callable,wanted,id);
    } else if (symbol >= 0 && ["print","write","printError","writeError"].includes(this.binding.symbols[symbol].name)) intrinsic = this.binding.symbols[symbol].name;
    else if (symbol >= 0) {
      const name: string = this.binding.symbols[symbol].name; let values: number[] = [];
      const parameters: string[] = functionParams(signature); let at: number = 0;
      for (const e of n.edges) if (e.role == EdgeRole.Args) {
        let value: number = at < parameters.length ? this.looseArgument(e.node,parameters[at]) : -1; if (value < 0) value = at < parameters.length ? this.argumentValue(e.node,parameters[at]) : this.expression(e.node);
        if (at < parameters.length) value = this.convert(value,this.typeId(parameters[at],e.node),e.node);
        values.push(value); at = at+1;
      }
      if (numericType(name) && values.length == 1) return this.convert(values[0],typeId,id);
      return this.runtime("builtin."+name,typeId,values,id,["runtime","opaque"]);
    } else { this.fail(id,"Llamada sin destino de frontend"); return -1; }
    // console.log(...lista) con any: los valores, sueltos.
    if (intrinsic != "" && this.dynamics && this.spreadShape(id,EdgeRole.Args).includes("s")) return this.anyCall("print",typeId,[this.anyCall("array",this.anyId(id),this.anyArguments(id),this.spreadShape(id,EdgeRole.Args),id)],intrinsic,id);
    let operands: number[] = []; let positions: number[] = []; let spread: boolean[] = [];
    const formals: string[] = functionParams(signature); if (n.get(AttributeKind.Callee).startsWith("nativeEmit") || n.get(AttributeKind.Callee) == "nativeListener") this.eventTypes(n.get(AttributeKind.Callee) == "nativeListener",formals,id);
    for (const e of n.edges) if (e.role == EdgeRole.Args) {
      const position: number = this.checked.files[callingModule].argumentParameters[e.node] >= 0 ? this.checked.files[callingModule].argumentParameters[e.node] : positions.length; positions.push(position);
      let value: number = -1;
      if (this.preparedCall == id) value = this.preparedArguments[operands.length];
      else if (intrinsic != "" && this.result.typeDefinitions[this.typeId(this.checked.files[callingModule].types[e.node],e.node)].resource && [NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(this.kindOf(e.node))) value = this.emit("borrow",this.typeId("constRef<"+this.resolved(this.checked.files[callingModule].types[e.node])+">",e.node),[],this.rootPlace(e.node),-1,"constRef",e.node);
      else if (position < formals.length && !formals[position].startsWith("...")) { if (this.dynamics && selected >= 0 && this.graph.library != "" && this.graph.modules[owner].file == this.graph.library+"/number.ts") value = this.looseArgument(e.node,formals[position]); if (value < 0) value = this.argumentValue(e.node,formals[position]); }
      else { value = this.expression(e.node); if (intrinsic != "" && this.kindOf(e.node) == NodeKind.SpreadElement) value = this.unshared(value,e.node); }
      operands.push(value); spread.push(this.kindOf(e.node) == NodeKind.SpreadElement);
    }
    if (callee >= 0 || callable >= 0) {
      const parameters: string[] = functionParams(signature); let ordered: number[] = []; let nodes: number[] = [];
      if (callee >= 0) for (const e of this.graph.modules[owner].cached.result.ast.nodes[selected].edges) if (e.role == EdgeRole.Params) nodes.push(e.node);
      const saved: number = this.argumentSymbols.length;
      for (let p: number = 0; p < parameters.length; p = p+1) {
        const formal: string = parameters[p]; let value: number = -1;
        if (formal.startsWith("...")) {
          const restType: number = this.typeId(formal.slice(3,formal.length),id); if (this.isAny(restType)) { let loose: number[] = []; let shape: string = ""; for (let a: number = 0; a < operands.length; a = a+1) if (positions[a] == p) { loose.push(this.toAny(operands[a],id)); shape = shape+(spread[a] ? "s" : "v"); } ordered.push(this.anyCall("array",restType,loose,shape,id)); if (callee >= 0 && p < nodes.length) { this.argumentSymbols.push(this.binding.files[owner].declarations[nodes[p]]); this.argumentValues.push(ordered[ordered.length-1]); } continue; } const arrayType: number = this.refs && this.sharedKind(restType) ? this.result.typeDefinitions[restType].arguments[0] : restType; let items: number[] = []; let names: string[] = [];
          for (let a: number = 0; a < operands.length; a = a+1) if (positions[a] == p) { items.push(!this.refs ? operands[a] : spread[a] ? this.convert(this.unshared(operands[a],id),arrayType,id) : this.convert(operands[a],this.result.typeDefinitions[arrayType].arguments[this.result.typeDefinitions[arrayType].kind == "pack" && items.length < this.result.typeDefinitions[arrayType].arguments.length ? items.length : 0],id)); names.push(spread[a] ? "spread" : "value"); }
          value = this.emit("aggregate",arrayType,items,-1,-1,"",id); this.setNames(names); if (restType != arrayType) value = this.convert(value,restType,id);
        } else {
          const at: number = irIndex(positions,p); const expected: number = this.typeId(formal,id);
          const fallback: boolean = callee >= 0 && p < nodes.length && bindingChild(this.graph.modules[owner].cached.result.ast.nodes[nodes[p]],EdgeRole.DefaultValue) >= 0; let slot: number = -1; let join: number = -1;
          // El argumento puede faltar (x: T | undefined) y el parámetro tiene valor por defecto: se elige al llamar.
          if (at >= 0 && fallback && this.result.typeDefinitions[this.valueType(operands[at])].kind == "Optional" && this.result.typeDefinitions[expected].kind != "Optional") {
            const given: number = this.local(-1,this.valueType(operands[at]),false,id); this.emit("store",-1,[operands[at]],given,-1,"",id); this.track(given); slot = this.local(-1,expected,false,id); this.track(slot);
            const yes: number = this.newBlock(id); const no: number = this.newBlock(id); join = this.newBlock(id); this.terminate("branch",this.optionalPresent(given,id),[yes,no],id);
            this.block = yes; this.emit("store",-1,[this.convert(this.optionalPayload(given,id),expected,id)],slot,-1,"",id); this.terminate("jump",-1,[join],id); this.block = no;
          }
          if (at >= 0 && slot < 0) value = this.convert(operands[at],expected,id);
          else if (callee >= 0 && p < nodes.length && bindingChild(this.graph.modules[owner].cached.result.ast.nodes[nodes[p]],EdgeRole.DefaultValue) >= 0) {
            const previousModule: number = this.module; this.module = owner;
            const context: number = this.contextFrom.length;
            for (let at: number = 0; at < this.result.functions[callee].substitutionFrom.length; at = at+1) { this.contextFrom.push(this.result.functions[callee].substitutionFrom[at]); this.contextTo.push(this.result.functions[callee].substitutionTo[at]); }
            // Un constRef<T> con valor por defecto presta un temporal, como un argumento (estatic_ts#503).
            const outerReceiver: number = this.receiverOverride; if (receiver >= 0) this.receiverOverride = receiver; // (n = this.x): el objeto del método
            this.metaCallModules.push(callingModule); this.metaCallNodes.push(id);
            value = this.argumentValue(this.childOf(nodes[p],EdgeRole.DefaultValue),formal);
            this.metaCallModules.pop(); this.metaCallNodes.pop();
            this.receiverOverride = outerReceiver;
            while (this.contextFrom.length > context) { this.contextFrom.pop(); this.contextTo.pop(); }
            this.module = previousModule; value = this.convert(value,expected,id);
            if (slot >= 0) { this.emit("store",-1,[value],slot,-1,"",id); this.terminate("jump",-1,[join],id); this.block = join; value = this.emit(this.result.typeDefinitions[expected].resource ? "move" : "load",expected,[],slot,-1,"",id); }
          } else if (this.isAny(expected)) value = this.toAny(-1,id);
          else if (genericBase(formal) == "Optional") value = this.emit("none",expected,[],-1,-1,"",id);
          else this.fail(id,"Argumento requerido ausente");
        }
        ordered.push(value);
        if (callee >= 0 && p < nodes.length) { this.argumentSymbols.push(this.binding.files[owner].declarations[nodes[p]]); this.argumentValues.push(value); }
      }
      while (this.argumentSymbols.length > saved) { this.argumentSymbols.pop(); this.argumentValues.pop(); }
      operands = ordered;
    }
    if (callee >= 0 && this.result.functions[callee].receiverType >= 0) {
      const receiverType: number = this.result.functions[callee].receiverType;
      const mode: string = this.result.typeDefinitions[receiverType].kind;
      if (mode == "rc") { const self: number = this.holder(receiver,id); if (self < 0) { this.fail(id,"Método sobre un objeto que no está compartido"); return -1; } operands = [this.convert(self,receiverType,id)].concat(operands); }
      else operands = [this.emit(mode == "constRef" ? "borrow" : "address",receiverType,[],receiver,-1,mode == "constRef" ? "constRef" : "",id)].concat(operands);
    }
    if (callee >= 0 && this.result.functions[callee].captureTypes.length > 0) { callable = this.closureValue(owner,selected,signature,id); callee = -1; }
    if (callable >= 0) operands = [callable].concat(operands);
    // #411: sobrecarga al estilo TypeScript: la implementación devuelve la unión y la firma elegida, uno de sus miembros.
    if (callee >= 0 && callable < 0 && intrinsic == "" && !escape && this.result.functions[callee].returns != typeId && ["sum","union"].includes(this.result.typeDefinitions[this.result.functions[callee].returns].kind)) {
      const returns: number = this.result.functions[callee].returns;
      const wide: number = this.emit(this.result.functions[callee].asynchronous ? "taskCreate" : "call",returns,operands,-1,callee,"",id);
      const p: number = this.local(-1,returns,false,id); this.emit("store",-1,[wide],p,-1,"",id); this.track(p);
      return this.emit("load",typeId,[],this.projection(p,"checkedView",typeId,-1,-1,id),-1,"",id);
    }
    const result: number = this.emit(escape ? "backendEscape" : intrinsic != "" ? "intrinsic" : callable >= 0 ? "callIndirect" : callee >= 0 && this.result.functions[callee].asynchronous ? "taskCreate" : "call",typeId,operands,-1,callee,intrinsic,id);
    if (callable >= 0) this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].signature = this.typeId(signature,id);
    return result;
  }
  primitiveConversion(id: number, name: string, typeId: number): number {
    const input: number = this.childOf(id,EdgeRole.Args); const empty: string = this.isUndefined(input) ? this.attributeOf(input,AttributeKind.Name) : "";
    if (name == "Boolean" && empty == "" && ["enum","literal"].includes(this.result.typeDefinitions[this.typeId(this.checked.files[this.module].types[input],input)].kind)) return this.truthyPlace(this.optionalInput(input,id),id);
    if (name == "Boolean") return empty == "" ? this.truth(input) : this.emit("constant",typeId,[],-1,-1,"false",id);
    if (name == "Number" && empty == "undefined") { const zero: number = this.emit("constant",typeId,[],-1,-1,"0",id); return this.emit("binary",typeId,[zero,zero],-1,-1,"/",id); } // NaN
    if (empty != "") return this.emit("constant",typeId,[],-1,-1,name == "String" ? empty : "0",id);
    let value: number = this.readValue(this.expression(input),input); const shape = this.result.typeDefinitions[this.valueType(value)];
    if (shape.kind == "any") return this.anyCall(name == "String" ? "text" : "number",typeId,[value],"",id);
    if (shape.kind == "enum") value = this.convert(value,shape.arguments[0],id);
    return this.runtime("builtin."+name,typeId,[value],id,["runtime","opaque"]);
  }
  classConstruct(id: number, typeId: number): number {
    const valueType: string = memoryValue(this.result.types[typeId]); const valueId: number = this.typeId(valueType,id); const nominal: number = canonicalSymbol(valueType);
    // #239: new WeakRef(x) es la conversión de x a weak<T>; las colecciones débiles nacen vacías.
    if (genericBase(valueType) == "weak") return this.expression(this.childOf(id,EdgeRole.Args));
    if (["WeakMap","WeakSet"].includes(genericBase(valueType))) return this.runtime("weakcoll.construct",valueId,[],id,["runtime","opaque"]);
    if (bytesType(valueType)) {
      // #241: un buffer o typed array propio, o una vista (préstamo) materializada en un local oculto.
      const formals: string[] = functionParams(this.resolved(this.checked.files[this.module].signatures[id])); let actuals: number[] = []; let at: number = 0;
      for (const e of this.node(id).edges) if (e.role == EdgeRole.Args) { actuals.push(this.unshared(at < formals.length ? this.convert(this.argumentValue(e.node,formals[at]),this.typeId(formals[at],e.node),e.node) : this.expression(e.node),e.node)); at = at+1; }
      const view: boolean = formals.length > 0 && borrowedType(formals[0]);
      const built: number = this.runtime(view ? "bytes.view" : "bytes.construct",valueId,actuals,id,["runtime","opaque"]);
      if (!view) return built;
      const p: number = this.local(-1,valueId,false,id); this.emit("store",-1,[built],p,-1,"",id); this.track(p);
      return this.emit("borrow",typeId,[],p,-1,this.result.typeDefinitions[typeId].kind,id);
    }
    // class Cache<K, V> { map = new Map<K, V>() }: la clave se conoce al usar la clase.
    if (["Map","Set"].includes(genericBase(valueType)) && !["scalar","literal","enum","rc","constRc",this.refs ? "function" : "rc"].includes(this.result.typeDefinitions[this.typeId(genericArguments(valueType)[0],id)].kind)) this.fail(id,"una clave de Map o Set tiene que ser un valor primitivo, un enum o un rc<T>, no '"+genericArguments(valueType)[0]+"'");
    if (["Map","Set"].includes(genericBase(valueType))) { let sources: number[] = []; for (const e of this.node(id).edges) if (e.role == EdgeRole.Args) sources.push(this.refs ? this.collectionSource(this.expression(e.node),valueId,e.node) : this.entriesOf(e.node,valueType)); return this.emit("collection",valueId,sources,-1,-1,this.attributeOf(id,AttributeKind.Form) == "record" ? "record" : "",id); }
    if (nominal < 0) { this.fail(id,"Construcción sin tipo nominal"); return -1; }
    const owner = this.binding.symbols[nominal]; const declaration = this.graph.modules[owner.module].cached.result.ast.nodes[owner.node];
    let actuals: number[] = []; let positions: number[] = [];
    const formals: string[] = functionParams(this.resolved(this.checked.files[this.module].signatures[id]));
    for (const e of this.node(id).edges) if (e.role == EdgeRole.Args) {
      const position: number = this.checked.files[this.module].argumentParameters[e.node] >= 0 ? this.checked.files[this.module].argumentParameters[e.node] : positions.length;
      actuals.push(position < formals.length && !formals[position].startsWith("...") ? this.argumentValue(e.node,formals[position]) : this.expression(e.node)); positions.push(position);
    }
    // Con --ref-objects el objeto nace ya compartido: el constructor puede guardar `this`.
    const shared: boolean = this.refs && (this.graph.modules[this.module].refObjects || this.graph.modules[owner.module].refObjects); const slotType: number = shared ? this.typeId("rc<"+valueType+">",id) : valueId;
    let empty: number = this.emit("emptyRecord",valueId,[],-1,-1,"",id); if (shared) empty = this.emit("own",slotType,[empty],-1,-1,"",id); const slot: number = this.local(-1,slotType,false,id); this.track(slot); this.emit("store",-1,[empty],slot,-1,"",id);
    const p: number = shared ? this.projection(slot,"deref",valueId,-1,-1,id) : slot;
    if (this.tree.base(valueType) != "") { this.constructChain(valueType,slot,actuals,id); return this.emit("load",slotType,[],slot,-1,"",id); }
    const constructor: number = this.checked.files[this.module].selected[id]; this.fieldValues(valueType,p,shared && this.refClass(valueType) ? slot : p,actuals,positions,constructor,id);
    if (constructor >= 0) this.runConstructor(p,actuals,id);
    return this.emit(this.result.typeDefinitions[slotType].resource ? "move" : "load",slotType,[],slot,-1,"",id);
  }
  // Los argumentos ya están evaluados: call() los usa en vez de repetir sus efectos.
  runConstructor(p: number, actuals: number[], id: number): void {
    const savedArguments: number[] = this.preparedArguments; const savedCall: number = this.preparedCall;
    this.preparedArguments = actuals; this.preparedCall = id; this.call(id,this.typeId("void",id),p);
    this.preparedArguments = savedArguments; this.preparedCall = savedCall;
  }
  // El objeto de `slot` (un rc<Hija>) como rc<Padre>, en otra variable oculta.
  seenAs(slot: number, text: string, id: number): number {
    const wanted: number = this.typeId("rc<"+text+">",id); const actual: number = this.result.functions[this.currentFunction].places[slot].typeId; if (actual == wanted) return slot;
    const seen: number = this.local(-1,wanted,false,id); this.track(seen); this.emit("store",-1,[this.convert(this.emit("load",actual,[],slot,-1,"",id),wanted,id)],seen,-1,"",id); return seen;
  }
  // Construye la parte de esa clase, en el orden de JavaScript. Un constructor de clase hija hace
  // lo demás en su super(…); si la clase no tiene, sus campos van después de los del padre.
  constructChain(text: string, slot: number, actuals: number[], id: number): void {
    const p: number = this.projection(slot,"deref",this.typeId(text,id),-1,-1,id); const base: string = this.tree.base(text); const constructor: number = this.checked.files[this.module].selected[id];
    const nominal = this.binding.symbols[canonicalSymbol(text)]; const own: boolean = constructor >= 0 && this.checked.files[this.module].selectedModules[id] == nominal.module && this.binding.files[nominal.module].parents[constructor] == nominal.node;
    if (base != "" && !own) this.constructChain(base,this.seenAs(slot,base,id),actuals,id);
    if (base == "" || !own) this.fieldValues(text,p,slot,[],[],-1,id);
    if (own) this.runConstructor(p,actuals,id);
  }
  superConstruct(id: number): number {
    const formals: string[] = functionParams(this.resolved(this.checked.files[this.module].signatures[id])); let actuals: number[] = [];
    for (const e of this.node(id).edges) if (e.role == EdgeRole.Args) { const position: number = this.checked.files[this.module].argumentParameters[e.node] >= 0 ? this.checked.files[this.module].argumentParameters[e.node] : actuals.length; actuals.push(position < formals.length && !formals[position].startsWith("...") ? this.argumentValue(e.node,formals[position]) : this.expression(e.node)); }
    const self: number = this.result.functions[this.currentFunction].captureTypes.length; const own: string = this.result.types[this.result.typeDefinitions[this.result.functions[this.currentFunction].receiverType].arguments[0]]; const base: string = this.tree.base(own);
    this.constructChain(base,this.seenAs(self,base,id),actuals,id);
    this.fieldValues(own,this.projection(self,"deref",this.typeId(own,id),-1,-1,id),self,[],[],-1,id); this.parameterFields(this.functionNodes[this.currentFunction]); return -1;
  }
  // constructor(readonly x: T): this.x = x.
  parameterFields(id: number): void {
    const f: number = this.currentFunction; const receiverPlace: number = this.result.functions[f].captureTypes.length; const shapeType: number = this.result.typeDefinitions[this.result.functions[f].receiverType].arguments[0];
    const root: number = this.projection(receiverPlace,"deref",shapeType,-1,-1,id);
    for (const e of this.node(id).edges) if (e.role == EdgeRole.Params && this.attributeOf(e.node,AttributeKind.ParameterProperty) == "true") {
      const name: string = this.attributeOf(e.node,AttributeKind.Name); let field: number = -1; for (let at: number = 0; at < this.result.typeDefinitions[shapeType].names.length; at = at+1) if (this.result.typeDefinitions[shapeType].names[at] == name) field = at;
      const symbol: number = this.binding.files[this.module].declarations[e.node]; const parameterType: number = this.typeId(this.checked.files[this.module].types[e.node],e.node);
      const value: number = this.emit(this.result.typeDefinitions[parameterType].resource ? "move" : "load",parameterType,[],this.place(symbol,e.node),-1,"",e.node);
      if (field >= 0) this.emit("store",-1,[value],this.projection(root,"field",this.result.typeDefinitions[shapeType].fields[field],-1,field,id),-1,"",id);
    }
  }
  // El valor inicial de cada campo que declara esa clase; `receiver` es el this de sus expresiones.
  fieldValues(valueType: string, p: number, receiver: number, actuals: number[], positions: number[], constructor: number, id: number): void {
    const valueId: number = this.typeId(valueType,id); const owner = this.binding.symbols[canonicalSymbol(valueType)]; const declaration = this.graph.modules[owner.module].cached.result.ast.nodes[owner.node];
    let fields: number[] = [];
    for (const e of declaration.edges) if (e.role == EdgeRole.Fields && this.graph.modules[owner.module].cached.result.ast.nodes[e.node].get(AttributeKind.IsStatic) != "true") fields.push(e.node);
    const previousModule: number = this.module; const previousReceiver: number = this.receiverOverride; this.receiverOverride = receiver;
    const context: number = this.contextFrom.length; const arguments: string[] = genericArguments(valueType); let parameter: number = 0;
    for (const e of declaration.edges) if (e.role == EdgeRole.TypeParameters && parameter < arguments.length) { this.contextFrom.push("@"+numberToString(this.binding.files[owner.module].declarations[e.node])); this.contextTo.push(arguments[parameter]); parameter = parameter+1; }
    for (let at: number = 0; at < fields.length; at = at+1) {
      const fieldNode = this.graph.modules[owner.module].cached.result.ast.nodes[fields[at]]; const name: string = fieldNode.get(AttributeKind.Name); let field: number = -1;
      for (let f: number = 0; f < this.result.typeDefinitions[valueId].names.length; f = f+1) if (this.result.typeDefinitions[valueId].names[f] == name) field = f;
      if (field < 0) continue;
      const fieldType: number = this.result.typeDefinitions[valueId].fields[field]; let value: number = -1;
      const position: number = irIndex(positions,at);
      if (constructor < 0 && position >= 0) value = this.convert(actuals[position],fieldType,id);
      else {
        const fallback: number = bindingChild(fieldNode,EdgeRole.DefaultValue);
        if (fallback >= 0) { this.module = owner.module; value = this.expression(fallback); this.module = previousModule; value = this.convert(value,fieldType,id); }
      }
      if (value >= 0) this.emit("store",-1,[value],this.projection(p,"field",fieldType,-1,field,id),-1,"",id);
    }
    this.module = previousModule; this.receiverOverride = previousReceiver;
    while (this.contextFrom.length > context) { this.contextFrom.pop(); this.contextTo.pop(); }
  }
  // new Map(otro) y new Set(otro): primero, la lista de sus valores.
  entriesOf(id: number, collection: string): number {
    const given: string = memoryValue(this.resolved(this.checked.files[this.module].types[id])); if (!["Map","Set","Generator"].includes(genericBase(given))) return this.expression(id);
    const parts: string[] = genericArguments(collection); return this.runtime("!Array.from",this.typeId(genericBase(collection) == "Map" ? "["+parts[0]+","+parts[1]+"][]" : parts[0]+"[]",id),[this.readValue(this.expression(id),id)],id,["runtime","read"]);
  }
  // new Map(entradas): los pares llegan compartidos y el Map se queda con su contenido.
  collectionSource(value: number, collection: number, id: number): number {
    const shape = this.result.typeDefinitions[collection]; let element: string = this.result.types[shape.arguments[0]]; if (shape.kind == "Map") element = "["+element+","+this.result.types[shape.arguments[1]]+"]"; else if (functionClose(element) >= 0 || splitTypes(element,"|").length > 1) element = "("+element+")";
    return this.convert(value,this.typeId(element+"[]",id),id);
  }
  matchExpression(id: number, typeId: number): number {
    let args: number[] = []; for (const e of this.node(id).edges) if (e.role == EdgeRole.Args) args.push(e.node);
    const subject: number = this.unwrappedPlace(args[0],this.typeId(memoryValue(this.resolved(this.checked.files[this.module].types[args[0]])),id));
    const subjectType: number = this.result.functions[this.currentFunction].places[subject].typeId;
    let discriminator: number = subject;
    if (args.length == 3) {
      const name: string = this.attributeOf(args[1],AttributeKind.Value); let field: number = -1; for (let at: number = 0; at < this.result.typeDefinitions[subjectType].names.length; at = at+1) if (this.result.typeDefinitions[subjectType].names[at] == name) field = at;
      if (field >= 0) discriminator = this.projection(subject,"field",this.result.typeDefinitions[subjectType].fields[field],-1,field,id);
      else if (this.result.typeDefinitions[subjectType].kind == "sum") discriminator = -1;
      else if (!["Optional","Result"].includes(this.result.typeDefinitions[subjectType].kind)) { this.fail(id,"Discriminador sin campo IR"); return -1; }
    }
    const result: number = this.result.types[typeId] == "void" ? -1 : this.local(-1,typeId,false,id); if (result >= 0) this.track(result);
    const join: number = this.newBlock(id); let fallback: boolean = false;
    for (const e of this.node(args[args.length-1]).edges) if (e.role == EdgeRole.Elements) {
      const item = this.node(e.node); const symbol: number = this.reference(e.node); const name: string = symbol >= 0 ? this.binding.symbols[symbol].name : ""; let values: number[] = []; for (const value of item.edges) if (value.role == EdgeRole.Args) values.push(value.node);
      const key: string = this.resolved(this.checked.files[this.module].caseValues[e.node]); let narrowed: number = subject;
      if (name != "otherwise") {
        let condition: number = -1;
        if (name == "whenType") {
          const tested: number = this.typeId(key.slice(5,key.length),e.node); const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[subjectType]+">",id),[],subject,-1,"constRef",id);
          condition = this.emit("typeTest",this.typeId("boolean",id),[view],-1,-1,"",e.node); this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].signature = tested;
        } else if (discriminator < 0) {
          // match(r, "kind", […]) sobre una unión de objetos.
          const field: string = this.attributeOf(args[1],AttributeKind.Value); const choices: number[] = this.sumChoices(args[0],subjectType);
          condition = this.discriminate(subject,choices,field,key,e.node);
          if (condition < 0) condition = this.binary("==",this.commonField(subject,choices,field,this.typeId(this.commonFieldType(choices,field),id),e.node),this.expression(values[0]),this.typeId("boolean",id),e.node);
        } else {
          let input: number = -1;
          if (args.length == 3 && ["Optional","Result"].includes(this.result.typeDefinitions[subjectType].kind)) { const name: string = this.attributeOf(args[1],AttributeKind.Value); const source: number = this.emit("load",subjectType,[],subject,-1,"",id); input = this.emit("property",this.typeId(name == "ok" ? "boolean" : "string",id),[source],-1,-1,name,id); }
          else input = this.emit("load",this.result.functions[this.currentFunction].places[discriminator].typeId,[],discriminator,-1,"",e.node);
          const candidate: number = this.expression(values[0]); condition = this.binary("==",input,candidate,this.typeId("boolean",id),e.node);
        }
        const yes: number = this.newBlock(e.node); const no: number = this.newBlock(e.node); this.terminate("branch",condition,[yes,no],e.node); this.block = yes;
        if (name == "whenType") narrowed = this.projection(subject,"checkedView",this.typeId(key.slice(5,key.length),e.node),-1,-1,e.node);
        this.matchCallback(values[values.length-1],narrowed,result,typeId,id); this.terminate("jump",-1,[join],id); this.block = no;
      } else { this.matchCallback(values[values.length-1],subject,result,typeId,id); this.terminate("jump",-1,[join],id); fallback = true; break; }
    }
    if (!fallback && this.open()) { this.cleanup(0,id); this.terminate("trap",-1,[],id); }
    this.block = join; return result < 0 ? -1 : this.emit(this.result.typeDefinitions[typeId].resource ? "move" : "load",typeId,[],result,-1,"",id);
  }
  // Tipo que abarca el campo en todas las alternativas: el primitivo si son literales.
  commonFieldType(choices: number[], name: string): string {
    let found: string[] = [];
    for (const choice of choices) { const holder: number = this.sumObject(choice); const at: number = this.fieldIndex(holder,name); if (at < 0) continue; for (const part of splitTypes(this.result.types[this.result.typeDefinitions[holder].fields[at]],"|")) { const wide: string = literalType(part) ? literalKind(part) : part; if (!found.includes(wide)) found.push(wide); } }
    return found.join("|");
  }
  matchCallback(callback: number, subject: number, result: number, resultType: number, id: number): void {
    const callable: number = this.expression(callback); const signature: number = this.valueType(callable); const parts = this.result.typeDefinitions[signature].arguments; let operands: number[] = [callable];
    if (parts.length > 1) {
      const formal: number = parts[0]; const mode: string = this.result.typeDefinitions[formal].kind; let p: number = subject;
      if (["ref","constRef"].includes(mode)) {
        const expected: number = this.result.typeDefinitions[formal].arguments[0]; if (expected != this.result.functions[this.currentFunction].places[p].typeId) p = this.result.typeDefinitions[expected].kind == "sum" ? this.exactView(p,expected,id) : this.projection(p,"checkedView",expected,-1,-1,id);
        operands.push(this.emit("borrow",formal,[],p,-1,mode,id));
      } else { if (!this.result.typeDefinitions[formal].resource) p = this.sumView(p,formal,id); const actual: number = this.result.functions[this.currentFunction].places[p].typeId; operands.push(this.convert(this.emit(this.result.typeDefinitions[actual].resource ? "move" : "load",actual,[],p,-1,"",id),formal,id)); }
    }
    const value: number = this.emit("callIndirect",parts[parts.length-1],operands,-1,-1,"",id); this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].signature = signature;
    if (result >= 0) this.emit("store",-1,[this.convert(value,resultType,id)],result,-1,"",id);
  }
  isUndefined(id: number): boolean {
    if (id < 0) return false; const n = this.node(id);
    if (n.kind != NodeKind.IdentifierExpression || !["undefined","null"].includes(n.get(AttributeKind.Name))) return false;
    const symbol: number = this.reference(id); return symbol >= 0 && (this.binding.symbols[symbol].module) < 0;
  }
  // Los módulos del runtime se escribieron con undefined: para ellos null es lo mismo.
  runtimeModule(): boolean { const file: string = this.graph.modules[this.module].file; return this.graph.prelude.includes(file) || (this.graph.library != "" && file.startsWith(this.graph.library+"/")); }
  emptyKind(id: number): string { return this.attributeOf(id,AttributeKind.Name) == "null" ? "null" : ""; }
  // Sin valor en p, ¿es null? Solo se pregunta si el programa usa null.
  isNull(p: number, id: number): number {
    const typeId: number = this.result.functions[this.currentFunction].places[p].typeId; const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[typeId]+">",id),[],p,-1,"constRef",id);
    return this.emit("isPresent",this.typeId("boolean",id),[view],-1,-1,"?null",id);
  }
  // El T | undefined vacío de tipo to que sale del que hay en p: conserva si era null.
  emptyFrom(p: number, to: number, id: number): number {
    if (!this.result.nulls) return this.emit("none",to,[],-1,-1,"",id);
    const result: number = this.local(-1,to,false,id); const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",this.isNull(p,id),[yes,no],id);
    this.block = yes; this.emit("store",-1,[this.emit("none",to,[],-1,-1,"null",id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = no; this.emit("store",-1,[this.emit("none",to,[],-1,-1,"",id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = join; return this.emit(this.result.typeDefinitions[to].resource ? "move" : "load",to,[],result,-1,"",id);
  }
  // a == b con los dos vacíos es cierto aunque uno sea null y el otro undefined.
  looseEqual(left: number, right: number, id: number): number {
    const answer: number = this.typeId("boolean",id); const a: number = this.local(-1,this.valueType(left),false,id); this.emit("store",-1,[left],a,-1,"",id); this.track(a); const b: number = this.local(-1,this.valueType(right),false,id); this.emit("store",-1,[right],b,-1,"",id); this.track(b);
    const result: number = this.local(-1,answer,false,id); const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",this.optionalPresent(a,id),[yes,no],id);
    this.block = yes; this.emit("store",-1,[this.binary("==",this.emit("load",this.valueType(left),[],a,-1,"",id),this.emit("load",this.valueType(right),[],b,-1,"",id),answer,id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = no; this.emit("store",-1,[this.emit("unary",answer,[this.optionalPresent(b,id)],-1,-1,"!",id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = join; return this.emit("load",answer,[],result,-1,"",id);
  }
  // typeof de una unión o de un T | undefined se decide al ejecutar: se prueba
  // cada alternativa con typeTest (o la presencia del Optional).
  dynamicTypeof(operand: number): boolean {
    const kind: string = this.result.typeDefinitions[this.typeId(this.checked.files[this.module].types[operand],operand)].kind;
    return ["union","sum","Optional"].includes(kind);
  }
  typeofTag(typeId: number): string {
    const text: string = this.result.types[typeId]; const kind: string = this.result.typeDefinitions[typeId].kind;
    if (numericType(text)) return "number";
    if (text == "string" || text == "boolean") return text;
    if (text == "void" || text == "undefined") return "undefined";
    if (kind == "function") return "function";
    return "object";
  }
  typeofValue(id: number, operand: number, typeId: number): number {
    // Una variable se prueba en su place, con su tipo completo: el estrechamiento
    // estático (typeof v == "boolean" antes) no cambia lo que hay al ejecutar.
    let input: number = -1;
    if (this.kindOf(operand) == NodeKind.IdentifierExpression && this.reference(operand) >= 0) {
      input = this.place(this.reference(operand),operand);
      while (input >= 0 && ["ref","constRef"].includes(this.result.typeDefinitions[this.result.functions[this.currentFunction].places[input].typeId].kind)) input = this.projection(input,"deref",this.result.typeDefinitions[this.result.functions[this.currentFunction].places[input].typeId].arguments[0],-1,-1,id);
    }
    if (input < 0) input = this.optionalInput(operand,id);
    const inputType: number = this.result.functions[this.currentFunction].places[input].typeId;
    const result: number = this.local(-1,typeId,false,id); this.track(result); const join: number = this.newBlock(id);
    let place: number = input; let alternatives: number[] = [];
    if (this.result.typeDefinitions[inputType].kind == "Optional") {
      const present: number = this.optionalPresent(input,id); const yes: number = this.newBlock(id); const no: number = this.newBlock(id);
      this.terminate("branch",present,[yes,no],id);
      this.block = no;
      if (this.result.nulls) { const empty: number = this.newBlock(id); const missing: number = this.newBlock(id); this.terminate("branch",this.isNull(input,id),[empty,missing],id); this.block = empty; this.emit("store",-1,[this.emit("constant",typeId,[],-1,-1,"object",id)],result,-1,"",id); this.terminate("jump",-1,[join],id); this.block = missing; }
      this.emit("store",-1,[this.emit("constant",typeId,[],-1,-1,"undefined",id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
      this.block = yes; const inner: number = this.result.typeDefinitions[inputType].arguments[0];
      place = this.projection(input,"checkedView",inner,-1,-1,id);
      if (["union","sum"].includes(this.result.typeDefinitions[inner].kind)) alternatives = this.result.typeDefinitions[inner].arguments; else alternatives.push(inner);
    } else alternatives = this.result.typeDefinitions[inputType].arguments;
    const placeType: number = this.result.functions[this.currentFunction].places[place].typeId;
    for (let at: number = 0; at < alternatives.length; at = at+1) {
      if (at == alternatives.length - 1) { this.emit("store",-1,[this.emit("constant",typeId,[],-1,-1,this.typeofTag(alternatives[at]),id)],result,-1,"",id); this.terminate("jump",-1,[join],id); break; }
      const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[placeType]+">",id),[],place,-1,"constRef",id);
      const test: number = this.emit("typeTest",this.typeId("boolean",id),[view],-1,-1,"",id); this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].signature = alternatives[at];
      const yes: number = this.newBlock(id); const no: number = this.newBlock(id); this.terminate("branch",test,[yes,no],id);
      this.block = yes; this.emit("store",-1,[this.emit("constant",typeId,[],-1,-1,this.typeofTag(alternatives[at]),id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
      this.block = no;
    }
    this.block = join; return this.emit("load",typeId,[],result,-1,"",id);
  }
  // Un (A | B) | undefined estrechado con !== undefined y luego con typeof o
  // instanceof se lee como A: primero el Optional, después la alternativa.
  optionalUnionView(p: number, expected: number, id: number): number {
    const actual: number = this.result.functions[this.currentFunction].places[p].typeId; const shape = this.result.typeDefinitions[actual];
    if (actual == expected || expected < 0) return p;
    // Tras instanceof, un rc<Animal> se usa como rc<Dog>: otra referencia al mismo objeto.
    if (this.refs && this.sharedKind(actual) && this.sharedKind(expected)) { this.implementation(expected,actual,id); return this.projection(p,"checkedView",expected,-1,-1,id); }
    if (["rc","constRc"].includes(shape.kind) && ["rc","constRc"].includes(this.result.typeDefinitions[expected].kind) && ["interface","intersection"].includes(this.result.typeDefinitions[shape.arguments[0]].kind)) {
      this.implementation(expected,actual,id); const seen: number = this.local(-1,expected,false,id); this.track(seen);
      this.emit("store",-1,[this.emit("convert",expected,[this.emit("load",actual,[],p,-1,"",id)],-1,-1,"",id)],seen,-1,"",id); return seen;
    }
    // u: Animal | string, tras instanceof Dog: la alternativa Animal, vista como Dog.
    if (this.tree.any && shape.kind == "sum" && !shape.arguments.includes(expected) && this.sharedKind(expected)) for (const part of shape.arguments) if (this.sharedKind(part) && irClassOf(this.result,this.result.typeDefinitions[expected].arguments[0],this.result.typeDefinitions[part].arguments[0])) return this.projection(this.projection(p,"checkedView",part,-1,-1,id),"checkedView",expected,-1,-1,id);
    if (["union","sum"].includes(shape.kind)) return shape.arguments.includes(expected) ? this.projection(p,"checkedView",expected,-1,-1,id) : p;
    if (shape.kind == "interface" && shape.methods.length > 0 && this.result.typeDefinitions[expected].kind == "record") return this.projection(p,"checkedView",expected,-1,-1,id);
    if (shape.kind != "Optional" || shape.arguments.length != 1) return p;
    const inner: number = shape.arguments[0];
    if (this.refs && inner != expected && this.sharedKind(inner) && this.sharedKind(expected)) return this.optionalUnionView(this.projection(p,"checkedView",inner,-1,-1,id),expected,id);
    if (inner == expected || !["union","sum"].includes(this.result.typeDefinitions[inner].kind)) return p;
    const present: number = this.projection(p,"checkedView",inner,-1,-1,id); return this.result.typeDefinitions[inner].kind == "union" || this.result.typeDefinitions[inner].arguments.includes(expected) ? this.projection(present,"checkedView",expected,-1,-1,id) : this.tree.any ? this.optionalUnionView(present,expected,id) : present;
  }
  // Lo que hay en un T | undefined ya comprobado, o en la alternativa ya conocida de una unión.
  presentView(p: number, expected: number, id: number): number {
    if (p < 0) return p; return this.narrowedOptional(this.result.functions[this.currentFunction].places[p].typeId,expected) ? this.projection(p,"checkedView",expected,-1,-1,id) : this.optionalUnionView(p,expected,id);
  }
  narrowedOptional(actual: number, expected: number): boolean {
    if (actual == expected || actual < 0 || expected < 0) return false;
    const shape = this.result.typeDefinitions[actual]; return shape.kind == "Optional" && shape.arguments.length == 1 && shape.arguments[0] == expected;
  }
  optionalInput(input: number, id: number): number {
    const value: number = this.expression(input); const p: number = this.local(-1,this.valueType(value),false,id); this.emit("store",-1,[value],p,-1,"",id); this.track(p); return p;
  }
  optionalPresent(p: number, id: number): number {
    const typeId: number = this.result.functions[this.currentFunction].places[p].typeId;
    const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[typeId]+">",id),[],p,-1,"constRef",id);
    return this.emit("isPresent",this.typeId("boolean",id),[view],-1,-1,"",id);
  }
  optionalPayload(p: number, id: number): number {
    const typeId: number = this.result.functions[this.currentFunction].places[p].typeId;
    const input: number = this.emit(this.result.typeDefinitions[typeId].resource ? "move" : "load",typeId,[],p,-1,"",id);
    return this.emit("unwrap",this.result.typeDefinitions[typeId].arguments[0],[input],-1,-1,"",id);
  }
  coalesce(id: number, left: number, right: number, typeId: number): number {
    const input: number = this.optionalInput(left,id); const condition: number = this.optionalPresent(input,id); const result: number = this.local(-1,typeId,false,id); this.track(result);
    const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",condition,[yes,no],id);
    this.block = yes; const payload: number = this.convert(this.optionalPayload(input,id),typeId,id); this.emit("store",-1,[payload],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = no; this.settleBranch(this.expression(right),typeId,result,join,id);
    this.block = join; return this.emit(this.result.typeDefinitions[typeId].resource ? "move" : "load",typeId,[],result,-1,"",id);
  }
  // El tipo de x en o?.x: el de la expresión sin su Optional, salvo que x ya sea T | undefined,
  // que no se envuelve dos veces (estatic_ts#520). El checker lo deja en la firma del acceso.
  accessedType(id: number): string {
    const whole: string = this.resolved(this.checked.files[this.module].types[id]); const own: string = this.resolved(functionReturn(this.checked.files[this.module].signatures[id]));
    return own == whole ? whole : genericArguments(whole)[0];
  }
  // f?.(x): si f está, la llama; si no, undefined, sin evaluar los argumentos.
  optionalCallee(id: number, typeId: number): number {
    let p: number = this.materialize(bindingChild(this.node(id),EdgeRole.Expression)); if (p < 0) return -1;
    let shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId];
    if (["ref","constRef","readonly"].includes(shape.kind)) { p = this.projection(p,"deref",shape.arguments[0],-1,-1,id); shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[p].typeId]; }
    const returnsVoid: boolean = this.result.types[typeId] == "void"; const result: number = returnsVoid ? -1 : this.local(-1,typeId,false,id); if (result >= 0) this.track(result);
    const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",this.optionalPresent(p,id),[yes,no],id);
    this.block = yes; const callable: number = this.emit("load",shape.arguments[0],[],this.projection(p,"checkedView",shape.arguments[0],-1,-1,id),-1,"",id);
    const value: number = this.call(id,returnsVoid ? typeId : this.typeId(this.accessedType(id),id),-1,callable); if (result >= 0) this.emit("store",-1,[this.convert(value,typeId,id)],result,-1,"",id); if (this.open()) this.terminate("jump",-1,[join],id);
    this.block = no; if (result >= 0) this.emit("store",-1,[this.emit("none",typeId,[],-1,-1,"",id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = join; return returnsVoid ? -1 : this.emit(this.result.typeDefinitions[typeId].resource ? "move" : "load",typeId,[],result,-1,"",id);
  }
  optionalAccess(id: number, typeId: number): number {
    const n = this.node(id); const object: number = bindingChild(n,EdgeRole.Object);
    // #246: o?.x con o un Optional<ptr<T>> (recurso) de un place: se mira en su sitio, sin copiarlo ni moverlo.
    const inPlace: boolean = this.result.typeDefinitions[this.typeId(this.checked.files[this.module].types[object],object)].resource && this.purePlace(object);
    const input: number = inPlace ? this.rootPlace(object) : this.optionalInput(object,id); const condition: number = this.optionalPresent(input,id);
    const returnsVoid: boolean = this.result.types[typeId] == "void"; const output: number = returnsVoid ? -1 : this.typeId(this.accessedType(id),id);
    const result: number = returnsVoid ? -1 : this.local(-1,typeId,false,id); if (result >= 0) this.track(result);
    const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id); this.terminate("branch",condition,[yes,no],id);
    this.block = yes; let p: number = -1;
    if (inPlace) p = this.projection(input,"checkedView",this.result.typeDefinitions[this.result.functions[this.currentFunction].places[input].typeId].arguments[0],-1,-1,id);
    else { const payload: number = this.optionalPayload(input,id); p = this.local(-1,this.valueType(payload),false,id); this.emit("store",-1,[payload],p,-1,"",id); this.track(p); }
    this.overrideNodes.push(object); this.overridePlaces.push(p); this.optionalActive.push(id);
    const value: number = n.kind == NodeKind.MemberCallExpression ? this.methodCall(id,output < 0 ? typeId : output) : this.memberValue(id,output);
    this.overrideNodes.pop(); this.overridePlaces.pop(); this.optionalActive.pop();
    if (!returnsVoid) this.emit("store",-1,[this.convert(value,typeId,id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = no; if (!returnsVoid) this.emit("store",-1,[this.emit("none",typeId,[],-1,-1,"",id)],result,-1,"",id); this.terminate("jump",-1,[join],id);
    this.block = join; return returnsVoid ? -1 : this.emit(this.result.typeDefinitions[typeId].resource ? "move" : "load",typeId,[],result,-1,"",id);
  }
  destructuring(id: number): void {
    if (this.dyn(bindingChild(this.node(id),EdgeRole.Initializer))) { this.anyDestructuring(id); return; }
    const n = this.node(id); let input: number = this.materialize(bindingChild(n,EdgeRole.Initializer));
    const held = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[input].typeId]; if (["ref","constRef","rc","constRc"].includes(held.kind)) input = this.projection(input,"deref",held.arguments[0],-1,-1,id);
    const sourceType: number = this.result.functions[this.currentFunction].places[input].typeId; let position: number = 0;
    for (const e of n.edges) if (e.role == EdgeRole.ArrayBindings || e.role == EdgeRole.ObjectBindings) {
      const item = this.node(e.node); const symbol: number = this.binding.files[this.module].declarations[e.node]; const expected: number = this.typeId(this.checked.files[this.module].types[e.node],e.node); const target: number = this.globalSymbols.includes(symbol) ? this.place(symbol,e.node) : this.variable(symbol,expected,e.node);
      const fallback: number = bindingChild(item,EdgeRole.DefaultValue); let projected: number = -1; let condition: number = -1; let optionalField: boolean = false;
      if (e.role == EdgeRole.ArrayBindings) {
        const index: number = this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(position),e.node);
        if (this.result.typeDefinitions[sourceType].kind == "tuple") { if (position < this.result.typeDefinitions[sourceType].arguments.length) projected = this.projection(input,"index",this.result.typeDefinitions[sourceType].arguments[position],index,-1,e.node); }
        else { projected = this.projection(input,"index",this.result.typeDefinitions[sourceType].arguments[0],index,-1,e.node); if (fallback >= 0) { const source: number = this.emit("load",sourceType,[],input,-1,"",id); const length: number = this.emit("property",this.typeId("number",id),[source],-1,-1,"length",id); condition = this.emit("binary",this.typeId("boolean",id),[index,length],-1,-1,"<",id); } }
      } else {
        const name: string = item.get(AttributeKind.Property); for (let at: number = 0; at < this.result.typeDefinitions[sourceType].names.length; at = at+1) if (this.result.typeDefinitions[sourceType].names[at] == name) projected = this.projection(input,"field",this.result.typeDefinitions[sourceType].fields[at],-1,at,e.node);
        // #223: { b = 1 } sobre un campo b?: T: si el campo está vacío, el valor por defecto.
        if (fallback >= 0 && projected >= 0 && this.narrowedOptional(this.result.functions[this.currentFunction].places[projected].typeId,expected)) { optionalField = true; condition = this.optionalPresent(projected,e.node); }
      }
      if (condition >= 0) {
        const yes: number = this.newBlock(e.node); const no: number = this.newBlock(e.node); const join: number = this.newBlock(e.node); this.terminate("branch",condition,[yes,no],e.node);
        this.block = yes; const value: number = optionalField ? this.optionalPayload(projected,e.node) : this.emit("load",this.result.functions[this.currentFunction].places[projected].typeId,[],projected,-1,"",e.node); this.emit("store",-1,[this.convert(value,expected,e.node)],target,-1,"",e.node); this.terminate("jump",-1,[join],e.node);
        this.block = no; this.emit("store",-1,[this.convert(this.expression(fallback),expected,e.node)],target,-1,"",e.node); this.terminate("jump",-1,[join],e.node); this.block = join;
      } else {
        const value: number = projected >= 0 ? this.emit("load",this.result.functions[this.currentFunction].places[projected].typeId,[],projected,-1,"",e.node) : this.expression(fallback);
        this.emit("store",-1,[this.convert(value,expected,e.node)],target,-1,"",e.node);
      }
      if (!this.globalSymbols.includes(symbol)) this.track(target); position = position+1;
    }
  }
  awaitValue(id: number, input: number, typeId: number): number {
    if (this.dyn(input)) return this.convert(this.suspendTask(id,this.anyCall("await",this.typeId("Promise<any>",id),[this.anyValue(input)],"",id),this.anyId(id)),typeId,id);
    let task: number = -1;
    if ([NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(this.kindOf(input))) task = this.emit("move",this.typeId(this.checked.files[this.module].types[input],input),[],this.rootPlace(input),-1,"",input);
    else task = this.expression(input);
    return this.suspendTask(id,task,typeId);
  }
  suspendTask(id: number, task: number, typeId: number): number {
    this.split(); const suspend: number = this.block; const resume: number = this.newBlock(id); const cancel: number = this.newBlock(id);
    this.result.functions[this.currentFunction].asynchronous = true; this.terminate("suspend",task,[resume,cancel],id);
    this.block = cancel; this.emit("dropFrame",-1,[],-1,-1,"",id); this.terminate("cancel",-1,[],id);
    this.block = resume; const value: number = this.emit("resume",typeId,[],-1,-1,"",id);
    this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].continuation = suspend; return value;
  }
  track(place: number): void {
    if (place >= 0 && this.result.typeDefinitions[this.result.functions[this.currentFunction].places[place].typeId].resource && this.cleanupScopes.length > 0) { this.cleanupScopes[this.cleanupScopes.length-1].places.push(place); if (this.tries.length > 0) this.tries[this.tries.length-1].places.push(place); }
  }
  cleanup(depth: number, id: number): void {
    for (let s: number = this.cleanupScopes.length-1; s >= depth; s = s-1) for (let p: number = this.cleanupScopes[s].places.length-1; p >= 0; p = p-1) this.emit("dropRemaining",-1,[],this.cleanupScopes[s].places[p],-1,"",id);
  }
  memoryBuiltin(id: number, name: string, typeId: number): number {
    const input: number = this.childOf(id,EdgeRole.Args); const p: number = name == "move" ? this.rootPlace(input) : this.unwrappedPlace(input,this.result.typeDefinitions[typeId].arguments[0]);
    return this.emit(name == "move" ? "move" : "borrow",typeId,[],p,-1,name,id);
  }
  runtime(name: string, typeId: number, operands: number[], id: number, effects: string[]): number {
    // Math.max(...lista): la lista compartida se lee por dentro.
    if (this.refs && name.startsWith("!Math.")) { let plain: number[] = []; for (const value of operands) plain.push(this.unshared(value,id)); operands = plain; }
    let parameters: number[] = []; for (const value of operands) parameters.push(this.valueType(value));
    let contract: number = -1;
    for (let at: number = 0; at < this.result.runtimeContracts.length; at = at+1) if (this.result.runtimeContracts[at].name == name && this.result.runtimeContracts[at].returns == typeId && irSameNumbers(this.result.runtimeContracts[at].parameters,parameters)) contract = at;
    if (contract < 0) { contract = this.result.runtimeContracts.length; this.result.runtimeContracts.push(new IrRuntimeContract(name,parameters,typeId,effects,"runtime:"+name)); }
    const result: number = this.emit("runtimeCall",typeId,operands,-1,-1,"",id);
    this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].contract = contract; return result;
  }
  // #254: m.set(k, v) y s.add(x) devuelven el propio contenedor, como en TS. Se
  // bajan como una llamada sin valor sobre el place del receptor; el resultado
  // es ese place (para encadenar sin copiar) o una copia si se usa como valor.
  chainCall(id: number): boolean {
    const n = this.node(id); if (n.kind != NodeKind.MemberCallExpression || n.get(AttributeKind.Optional) == "true" || this.dyn(this.childOf(id,EdgeRole.Object))) return false;
    const receiver: string = genericBase(memoryValue(this.resolved(this.checked.files[this.module].receivers[id]))); const name: string = n.get(AttributeKind.Method);
    return (receiver == "Map" && name == "set") || (receiver == "Set" && name == "add");
  }
  chainedPlace(id: number): number {
    this.mutatedPlace = -1; this.methodCall(id,this.typeId("void",id));
    if (this.mutatedPlace < 0) this.fail(id,"Llamada encadenada sin receptor modificable");
    return this.mutatedPlace;
  }
  restArgument(formal: string, position: number, values: number[], positions: number[], spread: boolean[], id: number): number {
    const restType: number = this.typeId(formal.slice(3,formal.length),id); const arrayType: number = this.sharedKind(restType) ? this.result.typeDefinitions[restType].arguments[0] : restType; let items: number[] = []; let names: string[] = [];
    for (let a: number = 0; a < values.length; a = a+1) if (positions[a] == position) { items.push(spread[a] ? this.convert(this.unshared(values[a],id),arrayType,id) : this.convert(values[a],this.result.typeDefinitions[arrayType].arguments[0],id)); names.push(spread[a] ? "spread" : "value"); }
    const value: number = this.emit("aggregate",arrayType,items,-1,-1,"",id); this.setNames(names); return restType == arrayType ? value : this.convert(value,restType,id);
  }
  // Un generador guarda 'this' prestado: el rc<T> más cercano del que cuelga su objeto se retiene en una
  // variable oculta, así sigue vivo aunque quien lo recorre cambie el original.
  retainOwner(receiver: number, id: number): void {
    let at: number = receiver;
    while (at >= 0) {
      const text: string = this.resolved(this.checked.files[this.module].types[at]);
      if (["rc","constRc"].includes(memoryMode(text)) && [NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(this.kindOf(at))) {
        const held: number = this.typeId(text,id); const p: number = this.local(-1,held,false,id); this.emit("store",-1,[this.convert(this.expression(at),held,id)],p,-1,"",id); this.track(p); return;
      }
      if (![NodeKind.MemberExpression,NodeKind.IndexExpression,NodeKind.UnaryExpression].includes(this.kindOf(at))) return;
      at = this.childOf(at,this.kindOf(at) == NodeKind.UnaryExpression ? EdgeRole.Operand : EdgeRole.Object);
    }
  }
  // super.m(…): el método del padre, sin mirar si se ha redefinido.
  superCall(id: number, typeId: number): number {
    const base: string = memoryValue(this.resolved(this.checked.files[this.module].receivers[id])); const own: number = this.expression(bindingChild(this.node(id),EdgeRole.Object)); const slot: number = this.local(-1,this.typeId("rc<"+base+">",id),false,id); this.track(slot);
    this.emit("store",-1,[this.convert(own,this.typeId("rc<"+base+">",id),id)],slot,-1,"",id); return this.call(id,typeId,this.projection(slot,"deref",this.typeId(base,id),-1,-1,id));
  }
  methodCall(id: number, typeId: number): number {
    if (this.tree.any && this.attributeOf(id,AttributeKind.Method).startsWith("$super.")) return this.attributeOf(id,AttributeKind.Method) == "$super." ? this.superConstruct(id) : this.superCall(id,typeId);
    const n = this.node(id); const receiver: number = bindingChild(n,EdgeRole.Object); const member: number = this.checked.files[this.module].members[id];
    if (member >= 0 && this.binding.symbols[member].kind == "UnionVariant") return this.unionConstructor(id,typeId);
    // Namespace member calls retain their resolved source function identity.
    if (member >= 0 && this.binding.symbols[member].kind == "FunctionDeclaration" && this.checked.files[this.module].selected[id] >= 0) return this.call(id,typeId);
    if (member >= 0 && ["ClassField","InterfaceField"].includes(this.binding.symbols[member].kind)) {
      const signature: string = this.resolved(this.checked.files[this.module].signatures[id]);
      let p: number = -1;
      if (this.globalSymbols.includes(member)) p = this.place(member,id);
      else {
        const base: number = this.unwrappedPlace(receiver,this.typeId(memoryValue(this.resolved(this.checked.files[this.module].receivers[id])),id));
        const shape = this.result.typeDefinitions[this.result.functions[this.currentFunction].places[base].typeId];
        for (let field: number = 0; field < shape.names.length; field = field+1) if (shape.names[field] == this.binding.symbols[member].name) p = this.projection(base,"field",shape.fields[field],-1,field,id);
      }
      if (p < 0) { this.fail(id,"Campo callable sin place"); return -1; }
      p = this.presentView(p,this.typeId(signature,id),id); const callable: number = this.emit("load",this.typeId(signature,id),[],p,-1,"",id);
      return this.call(id,typeId,-1,callable);
    }
    const resolvedReceiver: string = memoryValue(this.resolved(this.checked.files[this.module].receivers[id]));
    // Un método que alguna hija redefine se busca por la clase del objeto, como el de una interfaz.
    const redefined: boolean = member >= 0 && this.binding.symbols[member].kind == "ClassMethod" && this.tree.overridden(member);
    if (member >= 0 && (redefined || this.binding.symbols[member].kind == "InterfaceMethod")) {
      const actual: number = redefined ? -1 : this.memberFor(resolvedReceiver,n.get(AttributeKind.Method),this.resolved(this.checked.files[this.module].signatures[id]));
      if (actual >= 0 && this.binding.symbols[actual].kind == "ClassMethod") { const method = this.binding.symbols[actual]; return this.call(id,typeId,this.unwrappedPlace(receiver,this.typeId(resolvedReceiver,id)),-1,method.node,method.module); }
      const p: number = this.unwrappedPlace(receiver,this.typeId(resolvedReceiver,id));
      let operands: number[] = [];
      if (this.refs) { const self: number = this.holder(p,id); if (self >= 0) operands.push(self); } if (operands.length == 0) operands.push(this.emit("address",this.typeId("ref<"+resolvedReceiver+">",id),[],p,-1,"",id));
      const signature: string = this.resolved(this.checked.files[this.module].signatures[id]); const formals: string[] = functionParams(signature);
      let values: number[] = []; let positions: number[] = []; let spread: boolean[] = [];
      for (const e of n.edges) if (e.role == EdgeRole.Args) { const at: number = this.checked.files[this.module].argumentParameters[e.node] >= 0 ? this.checked.files[this.module].argumentParameters[e.node] : values.length; positions.push(at); values.push(at < formals.length && formals[at].startsWith("...") ? (this.refs && this.kindOf(e.node) == NodeKind.SpreadElement ? this.unshared(this.expression(e.node),e.node) : this.expression(e.node)) : this.argumentValue(e.node,formals[at])); spread.push(this.kindOf(e.node) == NodeKind.SpreadElement); }
      for (let at: number = 0; at < formals.length; at = at+1) { if (this.refs && formals[at].startsWith("...")) { operands.push(this.restArgument(formals[at],at,values,positions,spread,id)); continue; }
        const position: number = irIndex(positions,at); if (position < 0) {
        // m(a, veces?) llamado como m(a): el opcional que falta es undefined.
        const missing: number = this.typeId(formals[at],id); if (this.result.typeDefinitions[missing].kind == "Optional") { operands.push(this.emit("none",missing,[],-1,-1,"",id)); continue; }
        this.fail(id,"Argumento de interfaz ausente"); return -1;
      } operands.push(this.convert(values[position],this.typeId(formals[at],id),id)); }
      if (genericBase(functionReturn(signature)) == "Generator" || genericBase(functionReturn(signature)) == "AsyncGenerator") this.retainOwner(receiver,id);
      this.requestDispatch(this.typeId(resolvedReceiver,id),n.get(AttributeKind.Method),this.typeId(signature,id),id);
      const result: number = this.emit("interfaceCall",typeId,operands,-1,-1,n.get(AttributeKind.Method),id);
      this.result.functions[this.currentFunction].blocks[this.block].instructions[this.result.functions[this.currentFunction].blocks[this.block].instructions.length-1].signature = this.typeId(signature,id); return result;
    }
    if (member >= 0 && this.binding.symbols[member].kind == "ClassMethod") {
      const method = this.binding.symbols[member]; const declaration = this.graph.modules[method.module].cached.result.ast.nodes[method.node];
      if (declaration.get(AttributeKind.Generator) == "true" && declaration.get(AttributeKind.IsStatic) != "true") this.retainOwner(receiver,id);
      return this.call(id,typeId,declaration.get(AttributeKind.IsStatic) == "true" ? -1 : this.unwrappedPlace(receiver,this.typeId(memoryValue(this.resolved(this.checked.files[this.module].receivers[id])),id)));
    }
    let receiverType: string = memoryValue(this.resolved(this.checked.files[this.module].receivers[id])); if (literalType(receiverType)) receiverType = literalKind(receiverType); let name: string = n.get(AttributeKind.Method);
    // m?.[i]: sin contar desde el final si i es negativo, como at.
    if (n.get(AttributeKind.Form) == "index") name = genericBase(receiverType) == "Map" ? "get" : "item";
    if (["keys","values","entries"].includes(name) && ["Map","Set"].includes(genericBase(receiverType)) && this.result.typeDefinitions[typeId].kind == "Generator") {
      // m.keys().next() solo pide el primero: no hace falta copiar los demás.
      const user: number = this.binding.files[this.module].parents[id]; if (user >= 0 && this.kindOf(user) == NodeKind.MemberCallExpression) name = "first" + name;
    }
    // n.toFixed(2), n.toString(16)
    if (numericType(receiverType)) {
      const whole: boolean = ["i64","u64"].includes(receiverType); let inputs: number[] = [this.readValue(this.expression(receiver),id)]; if (!whole) inputs[0] = this.convert(inputs[0],this.typeId("number",id),id);
      for (const e of n.edges) if (e.role == EdgeRole.Args) inputs.push(this.convert(this.readValue(this.expression(e.node),e.node),this.typeId("number",id),e.node)); return this.runtime("number."+name,typeId,inputs,id,["runtime","read"]);
    }
    if (genericBase(receiverType) == "Promise") return this.promiseChain(id,typeId,name);
    let operands: number[] = []; let effects: string[] = ["runtime"]; let mutatedPlace: number = -1; let mutatedType: string = "";
    const receiverSymbol: number = this.reference(receiver);
    if (!(receiverSymbol >= 0 && (this.binding.symbols[receiverSymbol].module) < 0 && this.kindOf(receiver) == NodeKind.IdentifierExpression) && receiverType != "namespace" && !receiverType.startsWith("class:") && !receiverType.startsWith("!")) {
      if (receiverType == "Server" || ["push","pop","sort","shift","unshift","reverse","fill","splice","setLength","set","add","delete","clear"].includes(name) || (receiverType == "DataView" && name.startsWith("set")) || (genericBase(receiverType) == "Optional" && name == "take")) {
        // #195: el préstamo mutable del receptor se toma después de evaluar los
        // argumentos (this.lista.push(this.metodoQueMuta()) no choca).
        mutatedPlace = this.unwrappedPlace(receiver,this.typeId(receiverType,id)); mutatedType = receiverType; effects.push("mutate");
        if (this.refs) { let still: boolean = !["sort","reverse","fill"].includes(name) && !(["WeakMap","WeakSet"].includes(genericBase(receiverType)) && ["set","add"].includes(name)); for (const e of n.edges) if (e.role == EdgeRole.Args && !this.quiet(e.node)) still = false; if (!still) mutatedPlace = this.held(mutatedPlace,id); }
      } else if (receiverType == "Console") {
        // console no tiene estado: el receptor se evalúa, pero no es un argumento.
        this.expression(receiver);
      } else {
        const actual: number = this.typeId(this.checked.files[this.module].types[receiver],receiver);
        // Read-only calls on collection places borrow them too: loading by value copies the whole Map/Set/array per call.
        // Strings también: this.text.charAt(i) copiaba el string entero en cada llamada.
        const collection: boolean = ["Map","Set","WeakMap","WeakSet"].includes(genericBase(receiverType)) || receiverType.endsWith("[]") || receiverType == "string" || bytesType(receiverType);
        let borrowed: number = -1;
        if (this.refs && collection && receiverType != "string" && !this.result.typeDefinitions[actual].resource) { const p: number = this.held(this.unwrappedPlace(receiver,this.typeId(receiverType,id)),id); if (p >= 0) borrowed = this.emit("borrow",this.typeId("constRef<"+this.result.types[this.result.functions[this.currentFunction].places[p].typeId]+">",id),[],p,-1,"constRef",id); } else
        if (!this.result.typeDefinitions[actual].resource && collection && this.purePlace(receiver)) {
          const element: number = this.typeId(receiverType,id); const p: number = this.unwrappedPlace(receiver,element);
          if (p >= 0 && this.result.functions[this.currentFunction].places[p].typeId == element) borrowed = this.emit("borrow",this.typeId("constRef<"+this.result.types[element]+">",id),[],p,-1,"constRef",id);
        }
        if (borrowed >= 0) operands.push(borrowed);
        else if (this.result.typeDefinitions[actual].resource && [NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(this.kindOf(receiver))) operands.push(this.emit("borrow",this.typeId("constRef<"+this.result.types[actual]+">",id),[],this.rootPlace(receiver),-1,"constRef",id));
        else operands.push(this.expression(receiver));
      }
    }
    const formals: string[] = functionParams(this.resolved(this.checked.files[this.module].signatures[id])); let at: number = 0;
    for (const e of n.edges) if (e.role == EdgeRole.Args) { let value: number = (receiverType == "string" || receiverType == "!Math") && this.kindOf(e.node) != NodeKind.SpreadElement && formals.length > 0 ? this.looseArgument(e.node,at < formals.length && !formals[at].startsWith("...") ? formals[at] : receiverType == "!Math" ? "number" : "") : -1; if (value < 0) value = this.expression(e.node); if (this.dynamics && this.kindOf(e.node) == NodeKind.SpreadElement && this.isAny(this.valueType(value)) && formals.length > 0 && formals[formals.length-1].startsWith("...")) value = this.convert(value,this.typeId(formals[formals.length-1].slice(3,formals[formals.length-1].length),e.node),e.node); if (this.refs && this.kindOf(e.node) == NodeKind.SpreadElement) value = this.unshared(value,e.node); if (at < formals.length && !formals[at].startsWith("...")) value = this.convert(value,this.typeId(formals[at],id),id); operands.push(value); if (functionClose(this.result.types[this.valueType(value)]) >= 0) effects.push("invoke"); at = at+1; }
    if (mutatedPlace >= 0) { let ordered: number[] = [this.emit("address",this.typeId("ref<"+mutatedType+">",id),[],mutatedPlace,-1,"",id)]; for (const operand of operands) ordered.push(operand); operands = ordered; }
    this.mutatedPlace = mutatedPlace;
    const base: string = receiverType.startsWith("!") ? receiverType : genericBase(memoryValue(receiverType)) != "" ? genericBase(memoryValue(receiverType)) : receiverType.endsWith("[]") ? "array" : receiverType;
    // sort, reverse y fill devuelven el mismo array, no otro.
    if (this.refs && base == "array" && ["sort","reverse","fill"].includes(name) && mutatedPlace >= 0) { const same: number = this.holder(mutatedPlace,id); if (same >= 0) { this.runtime(base+"."+name,this.typeId("void",id),operands,id,effects); return same; } }
    if (this.refs && ["WeakMap","WeakSet"].includes(base) && ["set","add"].includes(name) && mutatedPlace >= 0 && this.result.types[typeId] != "void") { const same: number = this.holder(mutatedPlace,id); if (same >= 0) { this.runtime("weakcoll."+name,this.typeId("void",id),operands,id,effects); return same; } }
    if (["WeakMap","WeakSet"].includes(base)) return this.runtime("weakcoll."+(name == "delete" ? "remove" : name),typeId,operands,id,effects);
    return this.runtime((bytesType(receiverType) ? "bytes" : base)+"."+name,typeId,operands,id,effects);
  }
  // p.then(f): la promesa pasa a la tarea que la espera y llama a f.
  promiseChain(id: number, typeId: number, name: string): number {
    const n = this.node(id); const source: number = bindingChild(n,EdgeRole.Object); let task: number = -1;
    if ([NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(this.kindOf(source))) task = this.emit("move",this.typeId(this.checked.files[this.module].types[source],source),[],this.rootPlace(source),-1,"",source); else task = this.expression(source);
    return this.runtime("Promise."+name,typeId,[task,this.expression(bindingChild(n,EdgeRole.Args))],id,["runtime","invoke"]);
  }
  // #241: el receptor de una lectura de bytes se presta (constRef) si es un place; no se copia.
  bytesReceiver(id: number): number {
    const valueType: string = this.checked.files[this.module].types[id];
    if (!borrowedType(valueType) && this.purePlace(id)) {
      const element: number = this.typeId(memoryValue(valueType),id); const p: number = this.unwrappedPlace(id,element);
      if (p >= 0) return this.emit("borrow",this.typeId("constRef<"+memoryValue(valueType)+">",id),[],p,-1,"constRef",id);
    }
    return this.expression(id);
  }
  memberValue(id: number, typeId: number): number {
    const n = this.node(id); const symbol: number = this.checked.files[this.module].members[id];
    if (symbol < 0 && this.checked.files[this.module].receivers[id] == "!Math" && ["PI","E"].includes(n.get(AttributeKind.Member))) return this.emit("constant",typeId,[],-1,-1,n.get(AttributeKind.Member) == "PI" ? "3.141592653589793" : "2.718281828459045",id);
    // Shape.compare como valor: un método static es una función.
    if (symbol >= 0 && this.binding.symbols[symbol].kind == "ClassMethod" && this.graph.modules[this.binding.symbols[symbol].module].cached.result.ast.nodes[this.binding.symbols[symbol].node].get(AttributeKind.IsStatic) == "true") return this.closureValue(this.binding.symbols[symbol].module,this.binding.symbols[symbol].node,this.result.types[typeId],id);
    if (symbol >= 0 && this.binding.symbols[symbol].kind == "EnumMember") {
      const member = this.binding.symbols[symbol]; const declaration = this.graph.modules[member.module].cached.result.ast.nodes[member.node];
      const value = this.graph.modules[member.module].cached.result.ast.nodes[bindingChild(declaration,EdgeRole.Value)];
      return this.emit("constant",typeId,[],-1,-1,value.get(AttributeKind.LiteralType) == "string" ? value.get(AttributeKind.Value) : value.get(AttributeKind.Raw) != "" ? value.get(AttributeKind.Raw) : value.get(AttributeKind.Value),id);
    }
    if (symbol >= 0 && this.globalSymbols.includes(symbol)) { const p: number = this.refs ? this.presentView(this.place(symbol,id),typeId,id) : this.place(symbol,id); return this.refs ? this.convert(this.emit("load",this.result.functions[this.currentFunction].places[p].typeId,[],p,-1,"",id),typeId,id) : this.emit("load",typeId,[],p,-1,"",id); }
    // Una función de otro módulo (m.f) como valor.
    if (symbol >= 0 && this.binding.symbols[symbol].kind == "FunctionDeclaration") { const item = this.binding.symbols[symbol]; const selected: number = this.checked.files[this.module].selected[id]; return this.closureValue(item.module,selected >= 0 ? selected : item.node,this.result.types[typeId],id); }
    const name: string = n.get(AttributeKind.Member); const receiver: string = this.resolved(this.checked.files[this.module].receivers[id]);
    if (receiver == "ChildProcess" && ["stdin","stdout","stderr"].includes(name)) return this.runtime("ChildProcess."+name,typeId,[this.expression(bindingChild(n,EdgeRole.Object))],id,["runtime","read"]);
    if (receiver == "Request" && ["method","path","rawQuery","body"].includes(name)) return this.runtime("Request.property."+name,typeId,[this.expression(bindingChild(n,EdgeRole.Object))],id,["runtime","read"]);
    // #334: con un receptor constRef<string> / ref<T[]> el tipo llega sin
    // desenvolver; se mira el tipo del valor, como en las llamadas a métodos.
    const valueReceiver: string = literalType(memoryValue(receiver)) ? literalKind(memoryValue(receiver)) : memoryValue(receiver);
    if (genericBase(valueReceiver) == "IteratorResult") return this.runtime("IteratorResult."+name,typeId,[this.expression(bindingChild(n,EdgeRole.Object))],id,["runtime","read"]);
    if (bytesType(valueReceiver) && (name == "byteLength" || name == "length")) return this.runtime("bytes."+name,typeId,[this.bytesReceiver(bindingChild(n,EdgeRole.Object))],id,["runtime","read"]);
    if (valueReceiver == "symbol" && name == "description") return this.runtime("symbol.description",typeId,[this.expression(bindingChild(n,EdgeRole.Object))],id,["runtime","read"]);
    // La longitud de una tupla fija es una constante.
    if (name == "length" && semanticTuple(valueReceiver) && tupleRest(valueReceiver) == "") return this.emit("constant",typeId,[],-1,-1,numberToString(splitTypes(valueReceiver.slice(1,valueReceiver.length-1),",").length),id);
    // #233: t.length de una tupla con resto: los fijos más la longitud de la cola.
    if (name == "length" && tupleRest(valueReceiver) != "") {
      const tupleType: number = this.typeId(valueReceiver,id); const shape = this.result.typeDefinitions[tupleType]; const fixedCount: number = shape.arguments.length - 1;
      const p: number = this.unwrappedPlace(bindingChild(n,EdgeRole.Object),tupleType);
      const tail: number = this.projection(p,"index",shape.arguments[fixedCount],this.emit("constant",this.typeId("number",id),[],-1,-1,numberToString(fixedCount),id),-1,id);
      const size: number = this.emit("property",typeId,[this.emit("borrow",this.typeId("constRef<"+this.result.types[shape.arguments[fixedCount]]+">",id),[],tail,-1,"constRef",id)],-1,-1,"length",id);
      return this.emit("binary",typeId,[size,this.emit("constant",typeId,[],-1,-1,numberToString(fixedCount),id)],-1,-1,"+",id);
    }
    if (this.settledField(id)) return this.runtime("Result."+(name == "reason" ? "error" : name),typeId,[this.unshared(this.expression(bindingChild(n,EdgeRole.Object)),id)],id,["runtime","read"]);
    if (["length","size","kind","ok"].includes(name) && this.refs && valueReceiver != "string" && !semanticTuple(valueReceiver)) { const p: number = this.bodyPlace(bindingChild(n,EdgeRole.Object)); if (p >= 0) { const held: number = this.result.functions[this.currentFunction].places[p].typeId; if (["array","Map","Set","fixedArray"].includes(this.result.typeDefinitions[held].kind)) return this.emit("property",typeId,[this.emit("borrow",this.typeId("constRef<"+this.result.types[held]+">",id),[],p,-1,"constRef",id)],-1,-1,name,id); } }
    if (["length","size","kind","ok"].includes(name) && (valueReceiver == "string" || valueReceiver.endsWith("[]") || fixedArraySize(valueReceiver) >= 0 || semanticTuple(valueReceiver) || ["Map","Set","Optional","Result"].includes(genericBase(valueReceiver)))) { const input: number = bindingChild(n,EdgeRole.Object); const actual: number = this.typeId(this.checked.files[this.module].types[input],input); let value: number = -1;
      // #289: si el receptor es un place se lee prestado (sin copiar el array o el string).
      if (this.result.typeDefinitions[actual].resource || (this.purePlace(input) && (["array","Map","Set"].includes(this.result.typeDefinitions[actual].kind) || this.result.types[actual] == "string"))) value = this.emit("borrow",this.typeId("constRef<"+this.result.types[actual]+">",id),[],this.rootPlace(input),-1,"constRef",id); else value = this.expression(input); return this.emit("property",typeId,[value],-1,-1,name,id); }
    const place: number = this.rootPlace(id); if (place < 0) return -1; const stored: number = this.result.functions[this.currentFunction].places[place].typeId;
    return this.convert(this.emit("load",stored,[],place,-1,"",id),typeId,id);
  }
  definite(found: constRef<IrDiscriminant>, keys: string[]): boolean {
    for (const choice of found.choices) {
      const holder: number = this.sumObject(choice); const at: number = this.fieldIndex(holder,found.name); if (at < 0 || at >= this.result.typeDefinitions[holder].fields.length) return false;
      const own: string = this.result.types[this.result.typeDefinitions[holder].fields[at]]; if (!literalType(own) || splitTypes(own,"|").length > 1) return false;
    }
    for (const key of keys) {
      let matches: number = 0; for (const choice of found.choices) { const holder: number = this.sumObject(choice); if (this.literalKey(this.result.types[this.result.typeDefinitions[holder].fields[this.fieldIndex(holder,found.name)]]) == key) matches = matches+1; }
      if (matches > 1 && matches < found.choices.length - 1) return false;
    }
    return true;
  }
  switchStatement(id: number): void {
    const n = this.node(id); const subject: number = bindingChild(n,EdgeRole.Discriminant); const found: IrDiscriminant = this.discriminant(subject); let value: number = -1; let labels: string[] = [];
    if (found.place >= 0) for (const e of n.edges) if (e.role == EdgeRole.Clauses) for (const item of this.node(e.node).edges) if (item.role == EdgeRole.Labels) labels.push(this.checked.files[this.module].caseValues[item.node]);
    if (found.place < 0 || !this.definite(found,labels)) value = found.place < 0 ? this.readValue(this.expression(subject),id) : this.commonField(found.place,found.choices,found.name,this.typeId(memoryValue(this.checked.files[this.module].types[subject]),id),id);
    // switch (x) con x un T | null | undefined: primero se mira si tiene valor.
    let held: number = -1; let inner: number = -1;
    if (value >= 0) { const kept: number = this.valueType(value); if (this.result.typeDefinitions[kept].kind == "Optional") { held = this.local(-1,kept,false,id); this.emit("store",-1,[value],held,-1,"",id); this.track(held); inner = this.result.typeDefinitions[kept].arguments[0]; } }
    if (held < 0) value = this.readValue(value,id); const loose: number = held < 0 && value >= 0 && this.isAny(this.valueType(value)) ? this.keepAny(value,id) : -1;
    const total: boolean = this.checked.files[this.module].matchCoverage[id] == "total";
    const end: number = this.newBlock(id); let clauses: number[] = []; let blocks: number[] = []; let fallback: number = end;
    for (const e of n.edges) if (e.role == EdgeRole.Clauses) { clauses.push(e.node); const b: number = this.newBlock(e.node); blocks.push(b); if (this.kindOf(e.node) == NodeKind.DefaultClause) fallback = b; }
    for (let c: number = 0; c < clauses.length; c = c+1) for (const e of this.node(clauses[c]).edges) if (e.role == EdgeRole.Labels) {
      const key: string = this.checked.files[this.module].caseValues[e.node]; const split: number = key.indexOf(":",0);
      if (loose >= 0) {
        const next: number = this.newBlock(id); const subject: number = this.emit("load",this.anyId(id),[],loose,-1,"",id); const written: string = key.slice(0,split); const answer: number = this.typeId("boolean",id);
        this.terminate("branch",written == "absent" ? this.anyPure("is",answer,[subject],key.slice(split+1,key.length),id) : this.anyBinary("==",subject,this.toAny(this.emit("constant",this.typeId(written,e.node),[],-1,-1,key.slice(split+1,key.length),e.node),e.node),answer,id),[blocks[c],next],id); this.block = next; continue;
      }
      if (value < 0) { const next: number = this.newBlock(id); this.terminate("branch",this.discriminate(found.place,found.choices,found.name,key,e.node),[blocks[c],next],id); this.block = next; continue; }
      if (held >= 0) {
        const next: number = this.newBlock(id); const is: string = key.startsWith("absent:") ? key.slice(7,key.length) : "";
        if (is != "" && this.result.nulls) { const view: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[this.valueType(value)]+">",id),[],held,-1,"constRef",id); this.terminate("branch",this.emit("isPresent",this.typeId("boolean",id),[view],-1,-1,"?"+is,id),[blocks[c],next],id); this.block = next; continue; }
        if (is != "") { this.terminate("branch",this.optionalPresent(held,id),[next,blocks[c]],id); this.block = next; continue; }
        const present: number = this.newBlock(id); this.terminate("branch",this.optionalPresent(held,id),[present,next],id); this.block = present;
        const payload: number = this.readValue(this.optionalPayload(held,id),id); const known: string = this.result.types[this.valueType(payload)];
        const wanted: number = this.emit("constant",literalType(known) ? this.typeId(literalKind(known),e.node) : this.valueType(payload),[],-1,-1,key.slice(split+1,key.length),e.node);
        this.terminate("branch",this.emit("binary",this.typeId("boolean",id),[payload,wanted],-1,-1,"==",e.node),[blocks[c],next],id); this.block = next; continue;
      }
      const plain: string = this.result.types[this.valueType(value)]; const label: number = this.emit("constant",literalType(plain) ? this.typeId(literalKind(plain),e.node) : this.valueType(value),[],-1,-1,key.slice(split+1,key.length),e.node);
      const comparison: number = this.emit("binary",this.typeId("boolean",id),[value,label],-1,-1,"==",e.node);
      const next: number = this.newBlock(id); this.terminate("branch",comparison,[blocks[c],next],id); this.block = next;
    }
    // Un switch que cubre todos los casos no puede llegar aquí.
    if (total && fallback == end) this.terminate("trap",-1,[],id); else this.terminate("jump",-1,[fallback],id); this.breakTargets.push(end); this.breakDepths.push(this.cleanupScopes.length);
    for (let c: number = 0; c < clauses.length; c = c+1) { this.block = blocks[c]; for (const e of this.node(clauses[c]).edges) if (e.role == EdgeRole.Body) this.statement(e.node); if (this.open()) this.terminate("jump",-1,[c+1 < blocks.length ? blocks[c+1] : end],clauses[c]); }
    this.breakTargets.pop(); this.breakDepths.pop(); this.block = end;
  }
  yieldAll(source: number, id: number): void {
    const container: number = this.materialize(source); const containerType: number = this.result.functions[this.currentFunction].places[container].typeId;
    const sourceType: string = memoryValue(this.resolved(this.checked.files[this.module].types[source]));
    let elementType: number = this.typeId(genericBase(sourceType) == "Generator" || genericBase(sourceType) == "AsyncGenerator" ? genericArguments(sourceType)[0] : semanticElement(sourceType),id); if (this.refs) elementType = this.elementOf(containerType,elementType,id);
    const returns: number = this.result.functions[this.currentFunction].returns; const yielded: number = this.result.typeDefinitions[returns].arguments[0];
    if (genericBase(sourceType) == "AsyncGenerator") { this.yieldAwaited(container,genericArguments(sourceType)[0],yielded,id); return; }
    const cursor: number = this.emit("iterator",this.typeId("iterator<"+this.result.types[containerType]+","+this.result.types[elementType]+">",id),[],container,-1,"values",id);
    const test: number = this.newBlock(id); const body: number = this.newBlock(id); const end: number = this.newBlock(id); this.terminate("jump",-1,[test],id); this.block = test;
    const condition: number = this.emit("iterHasNext",this.typeId("boolean",id),[cursor],-1,-1,"",id); this.terminate("branch",condition,[body,end],id);
    this.block = body; const value: number = this.emit("iterNext",elementType,[cursor],-1,-1,"read",id);
    this.emit("yield",this.typeId("void",id),[this.convert(value,yielded,id)],-1,-1,"",id); this.terminate("jump",-1,[test],id); this.block = end;
  }
  // yield* g con g un AsyncGenerator: pide cada valor, lo espera y lo entrega.
  yieldAwaited(container: number, element: string, yielded: number, id: number): void {
    const test: number = this.newBlock(id); const body: number = this.newBlock(id); const end: number = this.newBlock(id); this.terminate("jump",-1,[test],id); this.block = test;
    const slot: number = this.asyncStep(container,element,id); this.terminate("branch",this.optionalPresent(slot,id),[body,end],id);
    this.block = body; this.emit("yield",this.typeId("void",id),[this.convert(this.optionalPayload(slot,id),yielded,id)],-1,-1,"",id); this.terminate("jump",-1,[test],id); this.block = end;
  }
  asyncStep(container: number, element: string, id: number): number {
    const optional: number = this.typeId("Optional<"+element+">",id); const generator: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[this.result.functions[this.currentFunction].places[container].typeId]+">",id),[],container,-1,"constRef",id);
    const task: number = this.runtime("AsyncGenerator.step",this.typeId("Promise<"+this.result.types[optional]+">",id),[generator],id,["runtime","opaque"]);
    const next: number = this.suspendTask(id,task,optional); const slot: number = this.local(-1,optional,false,id); this.emit("store",-1,[next],slot,-1,"",id); this.track(slot); return slot;
  }
  // #240: for await (const x of g) con g un AsyncGenerator<T>: espera g.next() hasta que venga vacío.
  asyncIteration(id: number): void {
    const n = this.node(id); const binding: number = bindingChild(n,EdgeRole.Binding); const source: number = bindingChild(n,EdgeRole.Iterable);
    const container: number = this.materialize(source); const containerType: number = this.result.functions[this.currentFunction].places[container].typeId;
    const bindingType: number = this.typeId(this.checked.files[this.module].types[binding],binding); const optional: number = this.typeId("Optional<"+this.result.types[bindingType]+">",id);
    const target: number = this.local(this.binding.files[this.module].declarations[binding],bindingType,false,binding);
    const test: number = this.newBlock(id); const body: number = this.newBlock(id); const end: number = this.newBlock(id); this.terminate("jump",-1,[test],id); this.block = test;
    const generator: number = this.emit("borrow",this.typeId("constRef<"+this.result.types[containerType]+">",id),[],container,-1,"constRef",id);
    const task: number = this.runtime("AsyncGenerator.step",this.typeId("Promise<"+this.result.types[optional]+">",id),[generator],id,["runtime","opaque"]);
    const next: number = this.suspendTask(id,task,optional); const slot: number = this.local(-1,optional,false,id); this.emit("store",-1,[next],slot,-1,"",id); this.track(slot);
    const condition: number = this.optionalPresent(slot,id); this.terminate("branch",condition,[body,end],id);
    this.block = body; this.freshCell(target,"",id); this.emit("store",-1,[this.optionalPayload(slot,id)],target,-1,"",id); this.cleanupScopes.push(new IrCleanupScope()); this.track(target);
    this.breakTargets.push(end); this.continueTargets.push(test); this.breakDepths.push(this.cleanupScopes.length-1); this.continueDepths.push(this.cleanupScopes.length-1);
    this.statement(bindingChild(n,EdgeRole.Body)); if (this.open()) { this.cleanup(this.cleanupScopes.length-1,id); this.terminate("jump",-1,[test],id); }
    this.cleanupScopes.pop(); this.breakTargets.pop(); this.continueTargets.pop(); this.breakDepths.pop(); this.continueDepths.pop(); this.block = end;
  }
  iteration(id: number): void {
    const n = this.node(id); const binding: number = bindingChild(n,EdgeRole.Binding); const source: number = bindingChild(n,n.kind == NodeKind.ForOfStatement ? EdgeRole.Iterable : EdgeRole.Target);
    if (this.dyn(source)) { this.anyIteration(id,source); return; } if (n.get(AttributeKind.Await) == "true" && genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[source]))) == "AsyncGenerator") { this.asyncIteration(id); return; }
    let container: number = this.materialize(source); if (this.refs && container >= 0 && this.sharedKind(this.result.functions[this.currentFunction].places[container].typeId)) container = this.result.functions[this.currentFunction].places[this.held(this.projection(container,"deref",this.result.typeDefinitions[this.result.functions[this.currentFunction].places[container].typeId].arguments[0],-1,-1,id),id)].base;
    const containerType: number = this.result.functions[this.currentFunction].places[container].typeId;
    const bindingType: number = this.typeId(this.checked.files[this.module].types[binding],binding); const awaited: boolean = n.get(AttributeKind.Await) == "true";
    let yielded: number = awaited ? this.typeId("Promise<"+this.result.types[bindingType]+">",id) : bindingType; if (this.refs && n.kind == NodeKind.ForOfStatement) yielded = this.elementOf(containerType,yielded,id);
    const iteratorType: number = this.typeId("iterator<"+this.result.types[containerType]+","+this.result.types[yielded]+">",id);
    const cursor: number = this.emit("iterator",iteratorType,[],container,-1,n.kind == NodeKind.ForInStatement ? "keys" : awaited ? "await-values" : "values",id);
    const target: number = this.local(this.binding.files[this.module].declarations[binding],bindingType,false,binding);
    const test: number = this.newBlock(id); const body: number = this.newBlock(id); const end: number = this.newBlock(id); this.terminate("jump",-1,[test],id); this.block = test;
    const condition: number = this.emit("iterHasNext",this.typeId("boolean",id),[cursor],-1,-1,"",id); this.terminate("branch",condition,[body,end],id);
    this.block = body; let value: number = this.emit("iterNext",yielded,[cursor],-1,-1,awaited ? "take" : "read",id); if (awaited) value = this.suspendTask(id,value,this.refs ? this.result.typeDefinitions[yielded].arguments[0] : bindingType); if (this.refs) value = this.convert(value,bindingType,id);
    this.freshCell(target,"",id); this.emit("store",-1,[value],target,-1,"",id); this.cleanupScopes.push(new IrCleanupScope()); this.track(target);
    this.breakTargets.push(end); this.continueTargets.push(test); this.breakDepths.push(this.cleanupScopes.length-1); this.continueDepths.push(this.cleanupScopes.length-1);
    const kept: boolean = this.keptGenerator(source); if (kept) this.openGenerators.push(container);
    this.statement(bindingChild(n,EdgeRole.Body)); if (kept) this.openGenerators.pop(); if (this.open()) { this.cleanup(this.cleanupScopes.length-1,id); this.terminate("jump",-1,[test],id); }
    this.cleanupScopes.pop(); this.breakTargets.pop(); this.continueTargets.pop(); this.breakDepths.pop(); this.continueDepths.pop(); this.block = end; if (kept) this.endGenerator(container,id);
  }
  // Al salir de un for…of con break, el generador guardado en una variable queda terminado, como en JavaScript.
  keptGenerator(source: number): boolean {
    return !(![NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(this.kindOf(source)) || !["Generator","AsyncGenerator"].includes(genericBase(memoryValue(this.resolved(this.checked.files[this.module].types[source])))));
  }
  endGenerator(container: number, id: number): void {
    this.runtime("Generator.close",this.typeId("void",id),[this.emit("borrow",this.typeId("constRef<"+this.result.types[this.result.functions[this.currentFunction].places[container].typeId]+">",id),[],container,-1,"constRef",id)],id,["runtime","opaque"]);
  }
  staticFields(id: number, collect: boolean): void {
    for (const e of this.node(id).edges) if (e.role == EdgeRole.Fields && this.attributeOf(e.node,AttributeKind.IsStatic) == "true") {
      const symbol: number = this.binding.files[this.module].declarations[e.node]; const typeId: number = this.typeId(this.checked.symbolTypes[symbol],e.node);
      if (collect) { this.globalSymbols.push(symbol); { const pendingPush: rc<IrPlace> = new IrPlace(this.checked.symbolIds[symbol],typeId,-1,false,this.source(e.node)); this.result.globals.push(pendingPush); } }
      else { const initializer: number = this.childOf(e.node,EdgeRole.DefaultValue); if (initializer < 0) { this.fail(e.node,"Campo estático sin inicializador explícito"); continue; } const p: number = this.place(symbol,e.node); this.emit("store",-1,[this.convert(this.expression(initializer),typeId,e.node)],p,-1,"",e.node); }
    }
  }
  statement(id: number): void {
    if (id < 0 || !this.open()) return;
    const n = this.node(id); const kind: NodeKind = n.kind;
    if (kind == NodeKind.Program || kind == NodeKind.BlockStatement) { this.cleanupScopes.push(new IrCleanupScope()); this.hoistShared(id); for (const e of n.edges) if (e.role == EdgeRole.Statements) this.statement(e.node); if (this.open()) this.cleanup(this.cleanupScopes.length-1,id); this.cleanupScopes.pop(); return; }
    if (kind == NodeKind.FunctionDeclaration) {
      return;
    }
    if ([NodeKind.ImportDeclaration,NodeKind.ExportNamedDeclaration,NodeKind.ExportAllDeclaration,NodeKind.ModuleHeaderDeclaration,NodeKind.TypeAliasDeclaration,NodeKind.InterfaceDeclaration].includes(kind)) return;
    if (kind == NodeKind.DeleteStatement && this.dyn(this.childOf(bindingChild(n,EdgeRole.Target),EdgeRole.Object))) { const removed: number = bindingChild(n,EdgeRole.Target); const holder: number = this.anyValue(this.childOf(removed,EdgeRole.Object)); this.anyCall("delete",this.typeId("void",id),[holder,this.anyValue(this.childOf(removed,EdgeRole.Index))],"",id); return; }
    if (kind == NodeKind.DeleteStatement) { const index = this.node(bindingChild(n,EdgeRole.Target)); const source: number = bindingChild(index,EdgeRole.Object); const p: number = this.refs ? this.bodyPlace(source) : this.materialize(source); const inputType: number = this.result.functions[this.currentFunction].places[p].typeId; const view: number = this.emit("borrow",this.typeId("ref<"+this.result.types[inputType]+">",id),[],p,-1,"ref",id); const key: number = this.expression(bindingChild(index,EdgeRole.Index)); this.runtime(this.result.typeDefinitions[inputType].kind+".delete",this.typeId("void",id),[view,key],id,["runtime","mutate"]); return; }
    if (kind == NodeKind.SwitchStatement) { this.switchStatement(id); return; }
    if (kind == NodeKind.TryStatement) { this.tryStatement(id); return; }
    if (kind == NodeKind.ThrowStatement) { const value: number = this.convert(this.expression(bindingChild(n,EdgeRole.Value)),this.typeId(this.checked.files[this.module].types[id],id),id); this.throwValue(value,id); return; }
    if (kind == NodeKind.ForOfStatement || kind == NodeKind.ForInStatement) { this.iteration(id); return; }
    if (kind == NodeKind.ClassDeclaration) { this.staticFields(id,false); return; }
    if (kind == NodeKind.EnumDeclaration || kind == NodeKind.UnionDeclaration) return;
    if (kind == NodeKind.ExportDefaultDeclaration) { const declaration: number = bindingChild(n,EdgeRole.Declaration); if (declaration >= 0 && [NodeKind.FunctionDeclaration,NodeKind.ClassDeclaration].includes(this.kindOf(declaration))) this.statement(declaration); else if (declaration >= 0) { const symbol: number = this.binding.files[this.module].declarations[declaration]; const p: number = this.place(symbol,declaration); this.emit("store",-1,[this.convert(this.expression(declaration),this.result.functions[this.currentFunction].places[p].typeId,id)],p,-1,"",id); } return; }
    if (kind == NodeKind.VariableDeclaration || kind == NodeKind.UsingDeclaration) {
      if (n.get(AttributeKind.Pattern) != "") { this.destructuring(id); return; }
      const symbol: number = this.binding.files[this.module].declarations[id]; const typeId: number = this.typeId(this.checked.files[this.module].types[id],id);
      const p: number = this.globalSymbols.includes(symbol) ? this.place(symbol,id) : this.variable(symbol,typeId,id);
      const initializer: number = bindingChild(n,EdgeRole.Initializer);
      if (this.isAny(typeId)) { this.emit("store",-1,[initializer < 0 ? this.toAny(-1,id) : this.anyValue(initializer)],p,-1,"",id); if (!this.globalSymbols.includes(symbol)) this.track(p); return; }
      if (initializer < 0 && this.result.typeDefinitions[typeId].kind == "Optional") { this.emit("store",-1,[this.emit("none",typeId,[],-1,-1,"",id)],p,-1,"",id); if (!this.globalSymbols.includes(symbol)) this.track(p); return; }
      if (initializer < 0) { this.fail(id,"Variable sin inicializador"); return; }
      const value: number = this.convert(["ref","constRef"].includes(this.result.typeDefinitions[typeId].kind) ? this.argumentValue(initializer,this.result.types[typeId]) : this.expression(initializer),typeId,id); this.emit("store",-1,[value],p,-1,"",id); if (!this.globalSymbols.includes(symbol)) this.track(p); return;
    }
    if (kind == NodeKind.ExpressionStatement && [NodeKind.AssignmentExpression,NodeKind.CompoundAssignmentExpression].includes(this.kindOf(bindingChild(n,EdgeRole.Expression)))) { this.assignmentPlace(bindingChild(n,EdgeRole.Expression)); return; }
    if (kind == NodeKind.ExpressionStatement && this.chainCall(bindingChild(n,EdgeRole.Expression))) { this.chainedPlace(bindingChild(n,EdgeRole.Expression)); return; }
    if (kind == NodeKind.ExpressionStatement) { const value: number = this.expression(bindingChild(n,EdgeRole.Expression)); if (value >= 0 && this.result.typeDefinitions[this.valueType(value)].resource && ![NodeKind.AssignmentExpression,NodeKind.CompoundAssignmentExpression].includes(this.kindOf(bindingChild(n,EdgeRole.Expression)))) this.emit("dropValue",-1,[value],-1,-1,"",id); return; }
    if (kind == NodeKind.ReturnStatement) {
      if (this.metaReturnTargets.length > 0) {
        this.cleanup(this.metaReturnDepths[this.metaReturnDepths.length - 1],id);
        this.terminate("jump",-1,[this.metaReturnTargets[this.metaReturnTargets.length - 1]],id);
        return;
      }
      // #236: return f() con f de tipo never: la llamada no vuelve, así que no hay valor que devolver.
      if (bindingChild(n,EdgeRole.Value) >= 0 && this.checked.files[this.module].types[bindingChild(n,EdgeRole.Value)] == "never") { this.expression(bindingChild(n,EdgeRole.Value)); this.terminate("unreachable",-1,[],id); return; }
      // return; en una función que devuelve T | undefined, y return undefined; en una que devuelve void.
      const kept: number = this.result.functions[this.currentFunction].bodyReturns;
      if (this.isAny(kept)) { const given: number = bindingChild(n,EdgeRole.Value); this.leaveReturn(given < 0 ? this.toAny(-1,id) : this.anyValue(given),id); return; }
      if (bindingChild(n,EdgeRole.Value) < 0 && this.result.typeDefinitions[kept].kind == "Optional") { this.leaveReturn(this.emit("none",kept,[],-1,-1,"",id),id); return; }
      if (this.isUndefined(bindingChild(n,EdgeRole.Value)) && this.result.types[kept] == "void") { this.leaveReturn(-1,id); return; }
      const value: number = this.expression(bindingChild(n,EdgeRole.Value));
      const converted: number = this.convert(value,this.result.functions[this.currentFunction].bodyReturns,id); this.leaveReturn(converted,id); return;
    }
    if (kind == NodeKind.IfStatement) {
      const ct: string = this.checked.files[this.module].types[id];
      if (ct == "!comptime-then") { const b: number = bindingChild(n,EdgeRole.ThenBranch); if (b >= 0) this.statement(b); return; }
      if (ct == "!comptime-else") { const b: number = bindingChild(n,EdgeRole.ElseBranch); if (b >= 0) this.statement(b); return; }
    }
    if (kind == NodeKind.IfStatement && this.settled(bindingChild(n,EdgeRole.Condition)) != 0) { this.statement(bindingChild(n,this.settled(bindingChild(n,EdgeRole.Condition)) > 0 ? EdgeRole.ThenBranch : EdgeRole.ElseBranch)); return; }
    if (kind == NodeKind.IfStatement) {
      const value: number = this.truth(bindingChild(n,EdgeRole.Condition));
      const yes: number = this.newBlock(id); const no: number = this.newBlock(id); const join: number = this.newBlock(id);
      this.terminate("branch",value,[yes,no],id);
      this.block = yes; this.statement(bindingChild(n,EdgeRole.ThenBranch)); const yesOpen: boolean = this.open(); if (yesOpen) this.terminate("jump",-1,[join],id);
      this.block = no; this.statement(bindingChild(n,EdgeRole.ElseBranch)); const noOpen: boolean = this.open(); if (noOpen) this.terminate("jump",-1,[join],id);
      this.block = join; if (!yesOpen && !noOpen) this.terminate("unreachable",-1,[],id); return;
    }
    if (kind == NodeKind.WhileStatement || kind == NodeKind.ForStatement) {
      this.cleanupScopes.push(new IrCleanupScope());
      const declared: number = this.symbols.length; this.statement(bindingChild(n,EdgeRole.Initializer)); const last: number = this.symbols.length;
      const test: number = this.newBlock(id); const body: number = this.newBlock(id); const increment: number = this.newBlock(id); const end: number = this.newBlock(id);
      this.terminate("jump",-1,[test],id); this.block = test;
      const condition: number = bindingChild(n,EdgeRole.Condition);
      if (condition >= 0) this.terminate("branch",this.truth(condition),[body,end],id); else this.terminate("jump",-1,[body],id);
      this.breakTargets.push(end); this.continueTargets.push(increment); this.breakDepths.push(this.cleanupScopes.length); this.continueDepths.push(this.cleanupScopes.length); this.block = body; this.statement(bindingChild(n,EdgeRole.Body));
      if (this.open()) this.terminate("jump",-1,[increment],id);
      this.block = increment; for (let p: number = declared; p < last; p = p+1) this.freshCell(p,"copy",id);
      this.expression(bindingChild(n,EdgeRole.Increment)); this.terminate("jump",-1,[test],id);
      this.breakTargets.pop(); this.continueTargets.pop(); this.breakDepths.pop(); this.continueDepths.pop(); this.block = end; this.cleanup(this.cleanupScopes.length-1,id); this.cleanupScopes.pop(); return;
    }
    if (kind == NodeKind.BreakStatement || kind == NodeKind.ContinueStatement) {
      const targets: number[] = kind == NodeKind.BreakStatement ? this.breakTargets : this.continueTargets;
      if (targets.length == 0) { this.fail(id,"Salida sin destino"); return; }
      this.leaveLoop(kind == NodeKind.BreakStatement,id); return;
    }
    this.fail(id,"Sentencia sin contrato de lowering: "+nodeKindName(kind));
  }
  runtimeLibrary(module: number): boolean {
    const file: string = this.graph.modules[module].file;
    return this.graph.prelude.includes(file) || (this.graph.library != "" && file.startsWith(this.graph.library+"/"));
  }
  // `workerData as T` de estatic:worker_threads (#445): T dice cómo leer los bytes recibidos.
  workerData(id: number): boolean {
    if (this.graph.library == "") return false;
    const symbol: number = canonicalSymbol(this.checked.files[this.module].types[id]); if (symbol < 0 || this.binding.symbols[symbol].name != "WorkerData") return false;
    return this.graph.modules[this.binding.symbols[symbol].module].file == workerLibrary(this.graph.library);
  }
  registerFunction(id: number): void {
    for (const e of this.node(id).edges) if (e.role == EdgeRole.TypeParameters) return;
    this.ensureFunction(this.module,id,this.checked.files[this.module].types[id]);
  }
  // Un import que solo trae tipos no ejecuta el módulo, como en TypeScript. Importa con
  // workers: el programa puede compartir un tipo con el fichero del worker sin ejecutarlo.
  importsValues(module: number, node: number): boolean {
    let specifiers: number = 0;
    for (const edge of this.graph.modules[module].cached.result.ast.nodes[node].edges) if (edge.role == EdgeRole.Specifiers) {
      specifiers = specifiers+1; const symbol: number = this.binding.files[module].declarations[edge.node];
      if (symbol < 0 || this.binding.symbols[symbol].namespaceModule >= 0 || this.binding.symbols[symbol].values) return true;
    }
    return specifiers == 0;
  }
  // Módulos que ejecuta un hilo: el prelude y lo que alcanza su fichero de entrada.
  threadOrder(entry: string): number[] {
    this.result.initializationOrder = []; for (let m: number = 0; m < this.graph.modules.length; m = m+1) this.orderState[m] = 0;
    for (let m: number = 0; m < this.graph.modules.length; m = m+1) if (this.graph.prelude.includes(this.graph.modules[m].file) || this.graph.modules[m].file == entry) this.order(m);
    return this.result.initializationOrder;
  }
  usesWorkers(): boolean { const library: string = workerLibrary(this.graph.library); for (const module of this.graph.modules) if (library != "" && module.file == library) return true; return false; }
  finalizers(initialization: constRef<number[]>): number[] {
    let order: number[] = [];
    for (let at: number = initialization.length-1; at >= 0; at = at-1) for (const module of this.result.modules) if (module.initializer == initialization[at]) order.push(module.finalizer);
    return order;
  }
  order(module: number): void {
    if (this.orderState[module] == 2) return;
    if (this.orderState[module] == 1) { this.module = module; this.fail(this.graph.modules[module].cached.result.ast.root,"Ciclo de inicialización de módulos"); return; }
    this.orderState[module] = 1;
    for (const request of this.graph.modules[module].requests) if (!request.typeOnly && (this.graph.workers.length == 0 || this.importsValues(module,request.node))) {
      for (let m: number = 0; m < this.graph.modules.length; m = m+1) if (this.graph.modules[m].file == request.dependency) this.order(m);
    }
    this.orderState[module] = 2; this.result.initializationOrder.push(this.result.modules[module].initializer);
  }
  // #234: un valor de tipo literal ("dev", 2) opera como su tipo base.
  // console.log(null): el checker le da tipo string, y se imprime su nombre.
  writtenAbsent(id: number): boolean { return this.checked.files[this.module].types[id] == "string" && this.isUndefined(id); }
  widenLiteral(value: number, id: number): number {
    const current: number = this.result.functions[this.currentFunction].values[value];
    if (current < 0 || this.result.typeDefinitions[current].kind != "literal") return value;
    return this.convert(value,this.result.typeDefinitions[current].discriminatorType,id);
  }
  // #200: los nodos de operador que el checker resolvió a un método de operador
  // (members[id]) se convierten aquí en la misma llamada object."op"(args).
  operatorCalls(): void {
    for (let m: number = 0; m < this.graph.modules.length && m < this.checked.files.length; m = m + 1) {
      const count: number = this.graph.modules[m].cached.result.ast.nodes.length;
      for (let id: number = 0; id < count && id < this.checked.files[m].members.length; id = id + 1) {
        const kind: NodeKind = this.graph.modules[m].cached.result.ast.nodes[id].kind;
        if (kind != NodeKind.BinaryExpression && kind != NodeKind.UnaryExpression && kind != NodeKind.IndexExpression && kind != NodeKind.AssignmentExpression && kind != NodeKind.MemberExpression) continue;
        const sid: number = this.checked.files[m].members[id];
        if (sid < 0 || sid >= this.binding.symbols.length) continue; const called: string = this.binding.symbols[sid].name; const accessor: boolean = called.startsWith("get ") || called.startsWith("set ");
        if (!accessor && (kind == NodeKind.MemberExpression || !operatorMethodNames().includes(called))) continue;
        const n: rc<AstNode> = this.graph.modules[m].cached.result.ast.nodes[id];
        if (accessor) {
          if (kind == NodeKind.MemberExpression) rewriteOperatorCall(this.graph,m,id,called,bindingChild(n,EdgeRole.Object),[]);
          else { const target: rc<AstNode> = this.graph.modules[m].cached.result.ast.nodes[bindingChild(n,EdgeRole.Target)]; rewriteOperatorCall(this.graph,m,id,called,bindingChild(target,EdgeRole.Object),[bindingChild(n,EdgeRole.Value)]); }
          continue;
        }
        if (kind == NodeKind.BinaryExpression) rewriteOperatorCall(this.graph,m,id,n.get(AttributeKind.Operator),bindingChild(n,EdgeRole.Left),[bindingChild(n,EdgeRole.Right)]);
        else if (kind == NodeKind.UnaryExpression) rewriteOperatorCall(this.graph,m,id,n.get(AttributeKind.Operator),bindingChild(n,EdgeRole.Operand),[]);
        else if (kind == NodeKind.IndexExpression) rewriteOperatorCall(this.graph,m,id,"[]",bindingChild(n,EdgeRole.Object),[bindingChild(n,EdgeRole.Index)]);
        else {
          const target: rc<AstNode> = this.graph.modules[m].cached.result.ast.nodes[bindingChild(n,EdgeRole.Target)];
          rewriteOperatorCall(this.graph,m,id,"[]=",bindingChild(target,EdgeRole.Object),[bindingChild(target,EdgeRole.Index),bindingChild(n,EdgeRole.Value)]);
        }
      }
    }
  }
  // Si el programa imprime algún objeto, el nombre de cada clase y los campos opcionales de cada interfaz.
  inspected(): void {
    let shows: boolean = false; for (const module of this.graph.modules) for (const name of ["util","assert","events"]) if (this.graph.library != "" && module.file == this.graph.library+"/node/"+name+".ts") shows = true;
    for (const contract of this.result.runtimeContracts) if (contract.name.startsWith("Console.") || contract.name.startsWith("builtin.print") || contract.name.startsWith("!Object.")) for (const parameter of contract.parameters) if (this.reachesObject(parameter,[])) shows = true;
    for (const f of this.result.functions) if (!shows) for (const block of f.blocks) for (const i of block.instructions) if (i.op == "intrinsic" && !shows) for (const operand of i.operands) if (this.reachesObject(f.values[operand],[])) shows = true;
    if (!shows) return; let names: string[] = [];
    for (let sid: number = 0; sid < this.binding.symbols.length; sid = sid+1) {
      const s = this.binding.symbols[sid]; if (s.module < 0 || s.node < 0) continue; if (s.kind == "ClassDeclaration") { names.push(this.checked.symbolIds[sid]); names.push("c"+s.name); continue; }
      if (s.kind != "InterfaceDeclaration") continue; const nodes = this.graph.modules[s.module].cached.result.ast; let optional: string[] = [];
      for (const edge of nodes.nodes[s.node].edges) if (edge.role == EdgeRole.Fields && nodes.nodes[edge.node].get(AttributeKind.Optional) == "true") optional.push(nodes.nodes[edge.node].get(AttributeKind.Name));
      if (optional.length > 0) { names.push(this.checked.symbolIds[sid]); names.push("i"+optional.join(",")); }
    }
    const root: rc<IrSource> = new IrSource("","",this.graph.entry,-1,0,0); this.result.annotations.push(new IrAnnotation(root,root,"inspected",names));
  }
  reachesObject(id: number, seen: number[]): boolean {
    if (id < 0 || seen.includes(id)) return false; const shape = this.result.typeDefinitions[id]; if (["record","interface","intersection"].includes(shape.kind)) return true;
    let next: number[] = seen; next.push(id); for (const part of shape.arguments) if (this.reachesObject(part,next)) return true; return false;
  }
  // return p() en una función async, con p una promesa: el checker le puso tipo al await que la espera.
  awaitedReturns(m: number): void {
    {
      const count: number = this.graph.modules[m].cached.result.ast.nodes.length;
      for (let id: number = 0; id < count && id < this.checked.files[m].types.length; id = id + 1) {
        const n: rc<AstNode> = this.graph.modules[m].cached.result.ast.nodes[id]; if (n.kind != NodeKind.ReturnStatement && n.kind != NodeKind.ArrowFunctionExpression) continue;
        const spare: number = bindingChild(n,EdgeRole.Operand); if (spare < 0 || this.checked.files[m].types[spare] == "") continue; const role: EdgeRole = n.kind == NodeKind.ReturnStatement ? EdgeRole.Value : EdgeRole.Body;
        const value: number = bindingChild(n,role); if (awaitReturned(this.graph,m,id,role) >= 0) this.binding.files[m].parents[value] = spare;
      }
    }
  }
  run(trace: boolean = false): IrProject {
    const loweringProfile=profileBegin();
    const started: number = Date.now();
    let reported: number = started;
    if (trace) progressDetail("frontend: IR: preparando módulos y tipos");
    // Require complete tables from a successful native analysis of this graph.
    if (!this.graph.success || !this.binding.success || !this.checked.success || this.graph.diagnostics.length > 0 || this.binding.diagnostics.length > 0 || this.checked.diagnostics.length > 0 || this.checked.files.length != this.graph.modules.length || this.binding.files.length != this.graph.modules.length || this.checked.moduleRecords.length != this.graph.modules.length || this.checked.symbolIds.length != this.binding.symbols.length || this.checked.symbolTypes.length != this.binding.symbols.length) {
      const source: rc<IrSource> = new IrSource("","",this.graph.entry,-1,0,0); this.result.diagnostics.push(new IrIssue("IR_INPUT","Se requiere un proyecto comprobado sin diagnósticos de una misma carga",source)); return this.result;
    }
    // #200: los operadores de clase se bajan como la llamada al método que resolvió el checker.
    this.operatorCalls();
    let nodeCount: number = 0; for (const m of this.graph.modules) { this.nodeOffsets.push(nodeCount); nodeCount = nodeCount+m.cached.result.ast.nodes.length; }
    for (let at: number = 0; at < nodeCount; at = at+1) { this.sourceIndex.push(-1); this.receiverSymbols.push(-1); }
    for (let sid: number = 0; sid < this.binding.symbols.length; sid = sid+1) {
      this.symbolByIdentity.set(this.checked.symbolIds[sid],sid);
      const s = this.binding.symbols[sid]; if (s.kind != "receiver" || s.module < 0 || s.scope < 0) continue;
      const owner: number = this.binding.scopes[s.scope].node; if (owner >= 0) this.receiverSymbols[this.nodeOffsets[s.module]+owner] = sid;
    }
    for (let m: number = 0; m < this.graph.modules.length; m = m+1) {
      this.module = m; const ast = this.graph.modules[m].cached.result.ast;
      if (this.checked.moduleRecords[m].file != this.graph.modules[m].file || this.checked.moduleRecords[m].sourceHash != this.graph.modules[m].cached.record.hash ||
          this.checked.files[m].types.length != ast.nodes.length || this.binding.files[m].declarations.length != ast.nodes.length ||
          this.binding.files[m].valueTargets.length != ast.nodes.length || this.checked.files[m].conversions.length != ast.nodes.length ||
          this.checked.files[m].selected.length != ast.nodes.length || this.checked.files[m].selectedModules.length != ast.nodes.length ||
          this.checked.files[m].exactIntegers.length != ast.nodes.length || this.checked.files[m].argumentParameters.length != ast.nodes.length ||
          this.checked.files[m].members.length != ast.nodes.length || this.checked.files[m].receivers.length != ast.nodes.length ||
          this.checked.files[m].signatures.length != ast.nodes.length || this.checked.files[m].constantStates.length != ast.nodes.length ||
          this.checked.files[m].caseValues.length != ast.nodes.length || this.checked.files[m].matchCoverage.length != ast.nodes.length ||
          this.binding.files[m].parents.length != ast.nodes.length) {
        { const pendingPush = new IrIssue("IR_INPUT","Tablas incompatibles con el AST",this.source(ast.root)); this.result.diagnostics.push(pendingPush); } return this.result;
      }
      for (let id: number = 0; id < ast.nodes.length; id = id+1) {
        const target: number = this.binding.files[m].valueTargets[id]; const declaration: number = this.binding.files[m].declarations[id];
        const selected: number = this.checked.files[m].selected[id]; const owner: number = this.checked.files[m].selectedModules[id];
        const member: number = this.checked.files[m].members[id];
        let valid: boolean = member >= -1 && member < this.binding.symbols.length && target >= -1 && target < this.binding.symbols.length && declaration >= -1 && declaration < this.binding.symbols.length;
        if (selected >= 0) { if (owner < 0 || owner >= this.graph.modules.length) valid = false; else if (selected >= this.graph.modules[owner].cached.result.ast.nodes.length) valid = false; }
        for (const e of ast.nodes[id].edges) if ((e.node) < 0 || e.node >= ast.nodes.length) valid = false;
        if (!valid) { { const pendingPush = new IrIssue("IR_INPUT","Identidad de entrada inválida",this.source(id)); this.result.diagnostics.push(pendingPush); } return this.result; }
      }
      this.awaitedReturns(m);
      // Preserve source annotations in ets-ir-2, including imported modules.
      // Read AST indices and values before mutating IR collections: the bootstrap
      // borrow checker does not permit overlapping AST views and result writes.
      for (let id: number = 0; id < ast.nodes.length; id = id+1) {
        for (let at: number = 0; at < ast.nodes[id].edges.length; at = at+1) {
          if (ast.nodes[id].edges[at].role != EdgeRole.Decorators) continue;
          const decoratorId: number = ast.nodes[id].edges[at].node;
          const name: string = ast.nodes[decoratorId].get(AttributeKind.Name);
          if (name != "cpp_native" && name != "include" && name != "cpp_include" && name != "link" && name != "dlexport") continue;
          let args: string[] = []; let valid: boolean = true;
          for (let argAt: number = 0; argAt < ast.nodes[decoratorId].edges.length; argAt = argAt+1) {
            if (ast.nodes[decoratorId].edges[argAt].role != EdgeRole.Args) continue;
            const valueId: number = ast.nodes[decoratorId].edges[argAt].node;
            if (ast.nodes[valueId].kind != NodeKind.LiteralExpression || ast.nodes[valueId].get(AttributeKind.LiteralType) != "string") { valid = false; break; }
            const literal: string = ast.nodes[valueId].get(AttributeKind.Value);
            args.push(literal);
          }
          const decoratorSource: rc<IrSource> = this.source(decoratorId);
          if (!valid || args.length != 1) {
            const issue: IrIssue = new IrIssue("IR_ANNOTATION","La anotación requiere un literal string",decoratorSource);
            this.result.diagnostics.push(issue);
          } else {
            const targetSource: rc<IrSource> = this.source(id);
            const annotation: IrAnnotation = new IrAnnotation(decoratorSource,targetSource,name,args);
            this.result.annotations.push(annotation);
          }
        }
      }
      this.orderState.push(0);
      for (const edge of this.node(ast.root).edges) if (edge.role == EdgeRole.Statements) {
        if (this.kindOf(edge.node) == NodeKind.ClassDeclaration) this.staticFields(edge.node,true);
        if (this.kindOf(edge.node) == NodeKind.ExportDefaultDeclaration) {
          const expression: number = this.childOf(edge.node,EdgeRole.Declaration); if (this.kindOf(expression) == NodeKind.ClassDeclaration) this.staticFields(expression,true); const symbol: number = this.binding.files[m].declarations[expression];
          if (symbol >= 0 && ![NodeKind.FunctionDeclaration,NodeKind.ClassDeclaration].includes(this.kindOf(expression))) { this.globalSymbols.push(symbol); { const pendingPush: rc<IrPlace> = new IrPlace(this.checked.symbolIds[symbol],this.typeId(this.checked.symbolTypes[symbol],expression),-1,false,this.source(expression)); this.result.globals.push(pendingPush); } }
        }

        if (this.kindOf(edge.node) == NodeKind.VariableDeclaration || this.kindOf(edge.node) == NodeKind.UsingDeclaration) {
          if (this.attributeOf(edge.node,AttributeKind.Pattern) != "") {
            for (const item of this.node(edge.node).edges) if (item.role == EdgeRole.ArrayBindings || item.role == EdgeRole.ObjectBindings) { const binding: number = this.binding.files[m].declarations[item.node]; this.globalSymbols.push(binding); { const pendingPush: rc<IrPlace> = new IrPlace(this.checked.symbolIds[binding],this.typeId(this.checked.files[m].types[item.node],item.node),-1,false,this.source(item.node)); this.result.globals.push(pendingPush); } }
            continue;
          }
          const symbol: number = this.binding.files[m].declarations[edge.node]; this.globalSymbols.push(symbol);
          { const pendingPush: rc<IrPlace> = new IrPlace(this.checked.symbolIds[symbol],this.typeId(this.checked.files[m].types[edge.node],edge.node),-1,false,this.source(edge.node)); this.result.globals.push(pendingPush); }
        }
      }
    }

    for (let m: number = 0; m < this.graph.modules.length; m = m+1) { this.module = m; for (const e of this.node(this.graph.modules[m].cached.result.ast.root).edges) if (e.role == EdgeRole.Statements && this.kindOf(e.node) == NodeKind.FunctionDeclaration) this.registerFunction(e.node); }
    // #450: en las librerías del runtime (estatic:* y el preludio) se bajan también todos
    // los métodos, no solo los que usa el programa. Así la unidad C++ de cada librería es
    // la misma en cualquier programa y su objeto, compilado al instalar, sirve siempre.
    for (let m: number = 0; m < this.graph.modules.length; m = m+1) if (this.runtimeLibrary(m)) {
      this.module = m;
      for (const e of this.node(this.graph.modules[m].cached.result.ast.root).edges) if (e.role == EdgeRole.Statements) {
        let declaration: number = e.node;
        if (this.kindOf(declaration) == NodeKind.ExportDefaultDeclaration) declaration = this.childOf(declaration,EdgeRole.Declaration);
        if (declaration < 0 || this.kindOf(declaration) != NodeKind.ClassDeclaration || this.childOf(declaration,EdgeRole.TypeParameters) >= 0) continue;
        const symbol: number = this.binding.files[m].declarations[declaration]; if (symbol < 0) continue;
        let methods: number[] = []; for (const item of this.node(declaration).edges) if (item.role == EdgeRole.Methods) methods.push(item.node);
        for (const method of methods) {
          this.module = m;
          if (this.childOf(method,EdgeRole.Body) < 0 || this.childOf(method,EdgeRole.TypeParameters) >= 0) continue;
          const instance: boolean = this.attributeOf(method,AttributeKind.IsStatic) != "true";
          this.ensureFunction(m,method,this.checked.files[m].types[method],instance ? "#"+numberToString(symbol) : "");
        }
      }
    }
    for (let m: number = 0; m < this.graph.modules.length; m = m+1) {
      this.module = m; const root: number = this.graph.modules[m].cached.result.ast.root; const record = this.checked.moduleRecords[m]; const index: number = this.result.functions.length;
      this.result.modules.push(new IrModule(record.id,record.sourceHash,record.file,index));
      { const pendingPush: rc<IrFunction> = new IrFunction("$init",record.id+":init",this.typeId("void",root),this.source(root)); this.result.functions.push(pendingPush); }
      this.functionModules.push(m); this.functionNodes.push(root); if (record.file == this.graph.entry) this.result.entry = index;
    }
    for (let m: number = 0; m < this.graph.modules.length; m = m+1) {
      this.module = m; const root: number = this.graph.modules[m].cached.result.ast.root; this.result.modules[m].finalizer = this.result.functions.length;
      { const pendingPush: rc<IrFunction> = new IrFunction("$fini",this.checked.moduleRecords[m].id+":fini",this.typeId("void",root),this.source(root)); this.result.functions.push(pendingPush); } this.functionModules.push(m); this.functionNodes.push(root);
    }
    for (let f: number = 0; f < this.result.functions.length; f = f+1) {
      if (trace && (f == 0 || Date.now()-reported >= 1000)) { reported = Date.now(); progressDetail("frontend: IR: función "+(f+1)+" de "+this.result.functions.length+" descubiertas ("+(reported-started)+" ms)"); }
      this.currentFunction = f; this.module = this.functionModules[f]; this.symbols = []; this.breakTargets = []; this.continueTargets = []; this.breakDepths = []; this.continueDepths = []; this.readOnlyPlaces = []; this.readOnlyFields = []; this.tries = []; this.thrower = -1; this.caught = -1; this.cleanupScopes = [new IrCleanupScope()];
      const id: number = this.functionNodes[f]; this.block = this.newBlock(id);
      if (this.result.functions[f].name == "$fini") {
        for (let g: number = this.globalSymbols.length-1; g >= 0; g = g-1) if (this.result.globals[g].source.moduleId == this.checked.moduleRecords[this.module].id && this.result.typeDefinitions[this.result.globals[g].typeId].resource) this.emit("dropRemaining",-1,[],this.place(this.globalSymbols[g],id),-1,"",id);
      } else if (this.kindOf(id) != NodeKind.Program) {
        for (let at: number = 0; at < this.result.functions[f].captureSymbols.length; at = at+1) {
          let symbol: number = -1; const captured: Optional<number> = this.symbolByIdentity.get(this.result.functions[f].captureSymbols[at]); if (captured.isPresent()) symbol = captured.value();
          const p: number = this.local(symbol,this.result.functions[f].captureTypes[at],false,id); this.result.functions[f].places[p].kind = "capture"; this.result.functions[f].places[p].field = at;
        }
        let parameter: number = 0;
        if (this.result.functions[f].receiverType >= 0) {
          const symbol: number = this.receiverSymbols[this.nodeOffsets[this.module]+id];
          this.local(symbol,this.result.functions[f].receiverType,true,id); parameter = 1;
        }
        for (const e of this.node(id).edges) if (e.role == EdgeRole.Params) {
          const symbol: number = this.binding.files[this.module].declarations[e.node]; const p = this.node(e.node);
          const slot: number = this.local(symbol,this.result.functions[f].parameterTypes[parameter],true,e.node); this.track(slot); parameter = parameter+1;
        }
        // En una clase hija, después de super(…).
        if (this.result.functions[f].receiverType >= 0 && this.attributeOf(id,AttributeKind.Name) == "constructor" && this.tree.base(this.result.types[this.result.typeDefinitions[this.result.functions[f].receiverType].arguments[0]]) == "") this.parameterFields(id);
        const body: number = this.childOf(id,EdgeRole.Body);
        if (body >= 0 && this.kindOf(body) != NodeKind.BlockStatement) { const value: number = this.expression(body); if (value < 0 && this.checked.files[this.module].types[body] == "never") this.terminate("unreachable",-1,[],id); else if (value >= 0 && this.result.types[this.result.functions[f].bodyReturns] == "void") {
          // (x) => xs.push(x) como () => void: el valor se descarta.
          if (this.result.typeDefinitions[this.valueType(value)].resource) this.emit("dropValue",-1,[value],-1,-1,"",id); this.cleanup(0,id); this.terminate("return",-1,[],id);
        } else { const returned: number = this.convert(value,this.result.functions[f].bodyReturns,id); this.cleanup(0,id); this.terminate("return",returned,[],id); } }
        else if (body >= 0) this.statement(body);
        else if (this.kindOf(id) == NodeKind.FunctionDeclaration) {
          let native: boolean = false;
          for (const edge of this.node(id).edges) if (edge.role == EdgeRole.Decorators && ["cpp_native","cpp_name"].includes(this.attributeOf(edge.node,AttributeKind.Name))) native = true;
          if (!native) this.fail(id,"Declaración de función sin cuerpo y sin @cpp_native");
        }
      } else this.statement(id);
      if (this.open()) {
        if (this.result.types[this.result.functions[f].bodyReturns] == "void" && !this.neverFunctions.includes(f)) { this.cleanup(0,id); this.terminate("return",-1,[],id); }
        else if (this.isAny(this.result.functions[f].bodyReturns)) { const absent: number = this.toAny(-1,id); this.cleanup(0,id); this.terminate("return",absent,[],id); }
        else if (this.result.typeDefinitions[this.result.functions[f].bodyReturns].kind == "Optional") { const absent: number = this.emit("none",this.result.functions[f].bodyReturns,[],-1,-1,"",id); this.cleanup(0,id); this.terminate("return",absent,[],id); }
        else this.terminate("unreachable",-1,[],id);
      }
      let changed: boolean = true;
      while (changed) { const before: number = this.result.dispatches.length+this.variantCount(); this.eventPairs(id); if (this.dynamics) this.anyPairs(id); if (this.tree.any) this.closeClasses(id); for (let at: number = 0; at < this.interfaceFrom.length; at = at+1) this.implementation(this.interfaceFrom[at],this.interfaceTo[at],id); for (let at: number = 0; at < this.sharedFrom.length; at = at+1) this.sharedImplementation(this.sharedFrom[at],this.sharedTo[at],id); changed = this.result.dispatches.length+this.variantCount() != before; }
    }
    if (trace) progressDetail("frontend: IR: ordenando módulos ("+(Date.now()-started)+" ms)");
    for (const file of this.graph.workers) { let worker: IrWorker = new IrWorker(file); worker.initializationOrder = this.threadOrder(file); worker.finalizationOrder = this.finalizers(worker.initializationOrder); this.result.workers.push(worker); }
    if (this.graph.workers.length > 0) this.result.initializationOrder = this.threadOrder(this.graph.entry);
    else for (let m: number = 0; m < this.graph.modules.length; m = m+1) this.order(m);
    this.result.finalizationOrder = this.finalizers(this.result.initializationOrder);
    for (let f: number = 0; f < this.result.functions.length; f = f+1) if (this.result.functions[f].asynchronous) { for (let value: number = 0; value < this.result.functions[f].values.length; value = value+1) this.result.functions[f].frameValues.push(value); for (let place: number = 0; place < this.result.functions[f].places.length; place = place+1) if ((this.result.functions[f].places[place].base) < 0 && (this.result.functions[f].places[place].global) < 0) this.result.functions[f].framePlaces.push(place); }
    if (trace) progressDetail("frontend: IR: preservando contratos ("+(Date.now()-started)+" ms)");
    if (this.result.diagnostics.length == 0) this.result = preserveContracts(this.graph,this.checked,this.result);
    if (this.result.diagnostics.length == 0) this.inspected();
    if (this.refs) { let classes: string[] = []; for (let sid: number = 0; sid < this.binding.symbols.length; sid = sid+1) { const s = this.binding.symbols[sid]; if (s.kind == "ClassDeclaration" && s.module >= 0) { classes.push(this.checked.symbolIds[sid]); classes.push((this.graph.modules[s.module].refObjects ? "ref " : "value ")+s.name); } } const root: rc<IrSource> = new IrSource("","",this.graph.entry,-1,0,0); this.result.annotations.push(new IrAnnotation(root,root,"refObjects",classes)); }
    if (this.result.diagnostics.length == 0 && this.graph.library != "" && this.usesWorkers()) this.result = linkWorkers(this.result,workerLibrary(this.graph.library));
    let blockCount:number=0;for(const functionIr of this.result.functions)blockCount=blockCount+functionIr.blocks.length;
    profileEnd("ir-lowering",loweringProfile,"functions="+numberToString(this.result.functions.length)+" types="+numberToString(this.result.types.length)+" blocks="+numberToString(blockCount));
    const borrowsProfile=profileBegin();
    if (trace) progressDetail("frontend: IR: finalizando préstamos ("+(Date.now()-started)+" ms)");
    // Antes que los enteros y los préstamos: así ven la llamada directa.
    if (this.result.diagnostics.length == 0) this.result = directCalls(this.result);
    // #285: variables locales enteras como i64 en vez de double.
    if (this.result.diagnostics.length == 0) this.result = inferIntegers(this.result);
    if (this.result.diagnostics.length == 0) this.result = finishBorrows(this.result);
    if (this.result.diagnostics.length == 0) moveLastUses(this.result);
    if (this.result.diagnostics.length == 0) foldConstants(this.result);
    profileEnd("ir-borrows",borrowsProfile);
    const verifyProfile=profileBegin();
    if (trace) progressDetail("frontend: IR: verificando IR ("+(Date.now()-started)+" ms)");
    if (this.result.diagnostics.length == 0) this.result.diagnostics = verifyIr(this.result);
    profileEnd("ir-verification",verifyProfile);
    if (trace) progressDetail("frontend: IR: completado ("+(Date.now()-started)+" ms)");
    this.result.success = this.result.diagnostics.length == 0; return this.result;
  }
}
export function lowerProject(graph: ModuleGraph, binding: BindingResult, checked: CheckResult, trace: boolean = false): IrProject {
  let shared: CheckResult = usesRefObjects(graph) ? shareObjects(graph,binding,checked) : checked; let lowering = new IrLowering(graph,binding,shared); let result: IrProject = lowering.run(trace);
  // Dos closures vivas que modifican la misma variable, o una y su función: no puede ser un
  // préstamo exclusivo, así que la comparten. Solo entonces: una celda cuesta más que una referencia.
  while (shareConflicting(binding,shared,result)) { let again = new IrLowering(graph,binding,shared); result = again.run(trace); }
  return result;
}
function shareConflicting(binding: BindingResult, checked: ref<CheckResult>, result: constRef<IrProject>): boolean {
  let changed: boolean = false;
  for (const issue of result.diagnostics) if (issue.symbol != "") {
    let symbol: number = -1; for (const capture of checked.captures) if (capture.mode == "reference" && checked.symbolIds[capture.symbol] == issue.symbol && binding.symbols[capture.symbol].kind != "receiver") symbol = capture.symbol;
    if (symbol < 0) continue; changed = true;
    for (let at: number = 0; at < checked.captures.length; at = at+1) if (checked.captures[at].symbol == symbol) checked.captures[at].mode = "shared";
  }
  return changed;
}
function irNameIndex(names: constRef<string[]>, name: string): number { for (let at: number = 0; at < names.length; at = at+1) if (names[at] == name) return at; return 0; }
