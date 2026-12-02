import { headers, cookies } from 'next/headers';
export const dynamic = 'force-dynamic';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function Child() {
  await sleep(Math.random() * 20);
  const h = await headers();
  return <p>inner={h.get('x-id')}=</p>;
}
export default async function Page() {
  const h = await headers();
  await sleep(Math.random() * 20);
  const c = await cookies();
  return <main><p>outer={h.get('x-id')}=</p><p>cookie={c.get('k')?.value}=</p><Child /></main>;
}
