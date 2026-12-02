interface P { a: number }
export const g = (p: any): P => { let z: number = 1; return p as P; };
export async function h() { await Promise.resolve(); new Promise(async (r) => r(1)); }
