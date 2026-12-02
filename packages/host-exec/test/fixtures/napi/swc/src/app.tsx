import React, { useState } from "react";
type Props = { label: string };
export function Button({ label }: Props) {
  const [n, setN] = useState<number>(0);
  return <button onClick={() => setN(n + 1)}>{label} {n}</button>;
}
export const add = (a: number, b: number): number => a + b;
enum Color { Red, Green }
export const c = Color.Green;
