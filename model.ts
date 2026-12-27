// Las operaciones forman parte del contrato con los backends.
export { irOperationIndex, irOperations, IrOperation } from "./operations";
// Backend-independent identities. All indices belong to this IR project/function.
export class IrSource {
  // Su texto en ets-ir-2: los orígenes se comparten entre instrucciones.
  wire: string;
  generatedId: string; generatedStart: number; generatedEnd: number;
  moduleId: string; sourceHash: string; file: string; node: number; start: number; end: number;
  constructor(moduleId: string, sourceHash: string, file: string, node: number, start: number, end: number) {
    this.wire = ""; this.generatedId = ""; this.generatedStart = -1; this.generatedEnd = -1; this.moduleId = moduleId; this.sourceHash = sourceHash; this.file = file; this.node = node; this.start = start; this.end = end;
  }
}
export class IrPlace {
  name: string; kind: string; base: number; index: number; field: number; readOnly: boolean;
  symbolId: string; typeId: number; global: number; parameter: boolean; source: rc<IrSource>;
  // --auto-ref: parámetro por valor que llega por referencia. No forma parte de ets-ir-2.
  lent: boolean;
  constructor(symbolId: string, typeId: number, global: number, parameter: boolean, source: rc<IrSource>) {
    this.lent = false; this.name = ""; this.kind = "local"; this.base = -1; this.index = -1; this.field = -1; this.readOnly = false;
    this.symbolId = symbolId; this.typeId = typeId; this.global = global; this.parameter = parameter; this.source = source;
  }
}
export class IrInstruction {
  continuation: number;
  lease: number; contract: number;
  names: string[]; signature: number; effects: string[];
  op: string; result: number; typeId: number; operands: number[]; place: number; callee: number; text: string; source: rc<IrSource>;
  constructor(op: string, result: number, typeId: number, source: rc<IrSource>) {
    this.continuation = -1; this.lease = -1; this.contract = -1; this.names = []; this.signature = -1; this.effects = [];
    this.op = op; this.result = result; this.typeId = typeId; this.operands = []; this.place = -1; this.callee = -1; this.text = ""; this.source = source;
  }
}
// Región try (#533): bloques protegidos. Se entra solo por `entry`; si algo lanza dentro, la
// ejecución sigue en `handler`, que es de la región de fuera (parent, o -1).
export class IrTry {
  parent: number; entry: number; handler: number;
  constructor(parent: number, entry: number, handler: number) { this.parent = parent; this.entry = entry; this.handler = handler; }
}
export class IrBlock {
  // Región try a la que pertenece, o -1.
  region: number;
  instructions: rc<IrInstruction>[]; terminator: string; value: number; targets: number[]; source: rc<IrSource>;
  constructor(source: rc<IrSource>) { this.region = -1; this.instructions = []; this.terminator = ""; this.value = -1; this.targets = []; this.source = source; }
}
export class IrFunction {
  tries: IrTry[];
  effectContracts: number[];
  frameValues: number[]; framePlaces: number[];
  leases: IrLease[];
  receiverType: number;
  signature: string; substitutionFrom: string[]; substitutionTo: string[];
  captureSymbols: string[]; captureTypes: number[]; captureModes: string[]; asynchronous: boolean; bodyReturns: number;
  // #240: function* (corutina que hace yield; devuelve Generator<T>).
  generator: boolean;
  name: string; symbolId: string; returns: number; parameterTypes: number[]; places: rc<IrPlace>[]; values: number[]; blocks: rc<IrBlock>[]; source: rc<IrSource>;
  constructor(name: string, symbolId: string, returns: number, source: rc<IrSource>) {
    this.tries = []; this.effectContracts = []; this.frameValues = []; this.framePlaces = []; this.leases = []; this.receiverType = -1; this.signature = ""; this.substitutionFrom = []; this.substitutionTo = []; this.captureSymbols = []; this.captureTypes = []; this.captureModes = []; this.asynchronous = false; this.generator = false; this.bodyReturns = returns;
    this.name = name; this.symbolId = symbolId; this.returns = returns; this.parameterTypes = []; this.places = []; this.values = []; this.blocks = []; this.source = source;
  }
}
export class IrModule {
  id: string; sourceHash: string; file: string; initializer: number; finalizer: number;
  constructor(id: string, sourceHash: string, file: string, initializer: number) { this.id = id; this.sourceHash = sourceHash; this.file = file; this.initializer = initializer; this.finalizer = -1; }
}
export class IrIssue {
  // symbol: la variable prestada, si el problema es un préstamo.
  code: string; message: string; source: rc<IrSource>; symbol: string;
  constructor(code: string, message: string, source: rc<IrSource>, symbol: string = "") { this.code = code; this.message = message; this.source = source; this.symbol = symbol; }
}
// Punto de entrada de un hilo (#445): `new Worker("file")` ejecuta estos inicializadores.
export class IrWorker {
  file: string; initializationOrder: number[]; finalizationOrder: number[];
  constructor(file: string) { this.file = file; this.initializationOrder = []; this.finalizationOrder = []; }
}
export class IrProject {
  // Algún módulo usa --ref-objects (#534). En ets-ir-2 lo dice la anotación "refObjects", con sus clases.
  refObjects: boolean;
  workers: IrWorker[];
  dispatches: IrDispatch[];
  effectContracts: IrEffectContract[]; annotations: IrAnnotation[];
  runtimeContracts: IrRuntimeContract[];
  typeDefinitions: rc<IrType>[]; finalizationOrder: number[];
  types: string[]; modules: IrModule[]; globals: rc<IrPlace>[]; functions: rc<IrFunction>[]; initializationOrder: number[]; entry: number; diagnostics: IrIssue[]; success: boolean;
  nulls: boolean; // el programa distingue null de undefined
  constructor() { this.refObjects = false; this.nulls = false; this.workers = []; this.dispatches = []; this.effectContracts = []; this.annotations = []; this.runtimeContracts = []; this.typeDefinitions = []; this.finalizationOrder = []; this.types = []; this.modules = []; this.globals = []; this.functions = []; this.initializationOrder = []; this.entry = -1; this.diagnostics = []; this.success = false; }
}

// Concrete method identities for structural interface dispatch, resolved by the producer.
export class IrDispatch {
  interfaceType: number; concreteType: number; name: string; signature: number; callee: number;
  constructor(interfaceType: number, concreteType: number, name: string, signature: number, callee: number) {
    this.interfaceType = interfaceType; this.concreteType = concreteType; this.name = name; this.signature = signature; this.callee = callee;
  }
}

// Logical shapes only: no target layout, C++ spelling or ABI decisions.
export class IrType {
  methods: string[]; methodTypes: number[];
  // En una clase con --inheritance: discriminatorType es su padre, variants las clases concretas que
  // puede tener el objeto (ella y sus hijas) y tag "abstract" si no se puede crear.
  variants: number[]; tag: string; discriminator: string; discriminatorType: number; discriminatorValue: string;
  numericKind: string; bits: number; isSigned: boolean;
  kind: string; arguments: number[]; fields: number[]; names: string[]; symbolId: string; resource: boolean; length: number;
  constructor(kind: string) { this.methods = []; this.methodTypes = []; this.variants = []; this.tag = ""; this.discriminator = ""; this.discriminatorType = -1; this.discriminatorValue = ""; this.numericKind = "none"; this.bits = 0; this.isSigned = false; this.kind = kind; this.arguments = []; this.fields = []; this.names = []; this.symbolId = ""; this.resource = false; this.length = -1; }
}
export class IrRuntimeContract {
  name: string; parameters: number[]; returns: number; effects: string[]; capability: string;
  constructor(name: string, parameters: number[], returns: number, effects: string[], capability: string) { this.name = name; this.parameters = parameters; this.returns = returns; this.effects = effects; this.capability = capability; }
}
// Un try mientras se baja su cuerpo: su región, lo que hay que limpiar si algo lanza y, si
// tiene finally, los bloques por los que pasa cada salida (return, break, continue).
export class IrTryFrame {
  region: number; outer: number; handler: number; finalizer: boolean; depth: number; places: number[];
  breaks: number; continues: number; returnExit: number; breakExit: number; continueExit: number; returned: number;
  constructor(region: number, outer: number, handler: number, finalizer: boolean, depth: number, breaks: number, continues: number) {
    this.region = region; this.outer = outer; this.handler = handler; this.finalizer = finalizer; this.depth = depth; this.places = [];
    this.breaks = breaks; this.continues = continues; this.returnExit = -1; this.breakExit = -1; this.continueExit = -1; this.returned = -1;
  }
}
export class IrCleanupScope {
  places: number[];
  constructor() { this.places = []; }
}
// r.kind con r una unión de objetos: dónde está r y qué alternativas puede tener ahí.
export class IrDiscriminant {
  place: number; choices: number[]; name: string;
  constructor() { this.place = -1; this.choices = []; this.name = ""; }
}
export class IrLease {
  place: number; value: number; mode: string;
  constructor(place: number, value: number, mode: string) { this.place = place; this.value = value; this.mode = mode; }
}

// Frontend effect obligations use persistent symbol IDs, never binder indices.
export class IrEffectBorrow {
  source: rc<IrSource>; callback: string; root: string; mode: string;
  constructor(source: rc<IrSource>, callback: string, root: string, mode: string) { this.source = source; this.callback = callback; this.root = root; this.mode = mode; }
}
export class IrEffectContract {
  source: rc<IrSource>; phase: string; creation: number; callees: number[];
  parameters: string[]; reads: string[]; writes: string[]; moves: string[]; invokes: string[]; retains: string[]; returned: string[];
  borrows: IrEffectBorrow[]; unknown: boolean; recursive: boolean; external: boolean;
  constructor(source: rc<IrSource>) { this.source = source; this.phase = "body"; this.creation = -1; this.callees = []; this.parameters = []; this.reads = []; this.writes = []; this.moves = []; this.invokes = []; this.retains = []; this.returned = []; this.borrows = []; this.unknown = false; this.recursive = false; this.external = false; }
}
export class IrAnnotation {
  source: rc<IrSource>; target: rc<IrSource>; name: string; arguments: string[];
  constructor(source: rc<IrSource>, target: rc<IrSource>, name: string, arguments: string[]) { this.source = source; this.target = target; this.name = name; this.arguments = arguments; }
}
