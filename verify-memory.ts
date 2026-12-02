import { IrFunction } from "./model";
import { irConstantIndex, irConstantIndices } from "./verify-shapes";
export function irPlacePath(f: constRef<IrFunction>, place: number, depth: number): string {
  if (place < 0 || place >= f.places.length || depth > f.places.length) return "invalid";
  const p = f.places[place];
  if ((p.base) < 0) return "p"+numberToString(place);
  const base: string = irPlacePath(f,p.base,depth+1);
  if (p.kind == "field") return base+".f"+numberToString(p.field);
  if (p.kind == "deref") return base+".d";
  if (p.kind == "index") { const constant: number = irConstantIndex(f,p.index); return base+".i"+(constant >= 0 ? numberToString(constant) : "v"+numberToString(p.index)); }
  return base;
}
// Rutas de todos los places de una función. Los índices constantes se buscan una sola vez.
export function irPlacePaths(f: constRef<IrFunction>): string[] {
  let paths: string[] = []; let constants: number[] = []; let ready: boolean = false;
  for (let place: number = 0; place < f.places.length; place = place+1) {
    const base: number = f.places[place].base;
    if (base < 0) { paths.push("p"+numberToString(place)); continue; }
    if (base >= place) { paths.push(irPlacePath(f,place,0)); continue; }
    if (f.places[place].kind == "field") paths.push(paths[base]+".f"+numberToString(f.places[place].field));
    else if (f.places[place].kind == "deref") paths.push(paths[base]+".d");
    else if (f.places[place].kind == "index") {
      if (!ready) { ready = true; constants = irConstantIndices(f); }
      const index: number = f.places[place].index; const constant: number = index >= 0 && index < constants.length ? constants[index] : -1;
      paths.push(paths[base]+".i"+(constant >= 0 ? numberToString(constant) : "v"+numberToString(index)));
    } else paths.push(paths[base]);
  }
  return paths;
}
export function irInitialPlace(f: constRef<IrFunction>, place: number): boolean {
  let root: number = place; let steps: number = 0;
  while (f.places[root].base >= 0 && (f.places[root].base) < root && steps < f.places.length) { root = f.places[root].base; steps = steps+1; }
  return f.places[root].parameter || f.places[root].global >= 0 || f.places[root].kind == "capture";
}
