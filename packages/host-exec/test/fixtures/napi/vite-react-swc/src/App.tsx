import { useState } from "react";
type Props = { start?: number };
export function App({ start = 0 }: Props) {
  const [count, setCount] = useState<number>(start);
  return <button onClick={() => setCount((c) => c + 1)}>count is {count}</button>;
}
