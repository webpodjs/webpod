// better-sqlite3 under ORMs: drizzle-orm's (drizzle-orm/better-sqlite3: its migrator on drizzle/, then CRUD, a
// join, aggregates, transactions, a prepared query, a constraint error) and prisma's client on
// @prisma/adapter-better-sqlite3 (generated/: prisma generate's client of prisma/schema.prisma, its types stripped; its
// tables from prisma/init.sql, prisma migrate diff's). What they return goes to stdout.
import fs from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { sqliteTable, integer, text } from "drizzle-orm/sqlite-core";
import { count, desc, eq, sql } from "drizzle-orm";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "./generated/client.js";

const out = [];
const log = (what, v) => out.push(what + " " + JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x + "n" : x)));
const error = (e) => [e.constructor.name, e.code ?? e.cause?.code ?? null, (e.cause ?? e).message.split("\n")[0]];
for (const f of ["drizzle.db", "prisma.db"]) fs.rmSync(f, { force: true });

// ---- drizzle-orm ----
const users = sqliteTable("users", { id: integer("id").primaryKey({ autoIncrement: true }), name: text("name").notNull(), email: text("email").notNull().unique() });
const posts = sqliteTable("posts", { id: integer("id").primaryKey({ autoIncrement: true }), title: text("title").notNull(), authorId: integer("author_id").notNull().references(() => users.id), published: integer("published", { mode: "boolean" }).notNull().default(false) });
const client = new Database("drizzle.db");
const db = drizzle({ client });
migrate(db, { migrationsFolder: "drizzle" });
migrate(db, { migrationsFolder: "drizzle" });
log("migrations", client.prepare("SELECT created_at, length(hash) AS hash FROM __drizzle_migrations ORDER BY id").all());
log("tables", client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all());
log("insert", db.insert(users).values([{ name: "Ada", email: "ada@example.com" }, { name: "Bob", email: "bob@example.com" }]).returning().all());
log("insert posts", db.insert(posts).values([{ title: "One", authorId: 1 }, { title: "Two", authorId: 1, published: true }, { title: "Three", authorId: 2 }]).run());
log("select", db.select().from(users).where(eq(users.email, "bob@example.com")).get());
log("update", db.update(posts).set({ published: true }).where(eq(posts.title, "One")).returning({ id: posts.id, published: posts.published }).all());
log("join", db.select({ user: users.name, post: posts.title, published: posts.published }).from(posts).leftJoin(users, eq(posts.authorId, users.id)).orderBy(desc(posts.id)).all());
log("group", db.select({ authorId: posts.authorId, n: count() }).from(posts).groupBy(posts.authorId).orderBy(posts.authorId).all());
log("$count", await db.$count(posts, eq(posts.published, true)));
const byEmail = db.select({ id: users.id }).from(users).where(eq(users.email, sql.placeholder("email"))).prepare();
log("prepared", [byEmail.get({ email: "ada@example.com" }), byEmail.get({ email: "nobody@example.com" }) ?? null]);
log("sql", db.all(sql`SELECT name, length(name) AS n FROM ${users} ORDER BY id`));
try { db.insert(users).values({ name: "Ada 2", email: "ada@example.com" }).run(); } catch (e) { log("unique", error(e)); }
try { db.insert(posts).values({ title: "Orphan", authorId: 99 }).run(); } catch (e) { log("foreign key", error(e)); }
log("transaction", db.transaction((tx) => { tx.insert(users).values({ name: "Cy", email: "cy@example.com" }).run(); return tx.select({ n: count() }).from(users).get(); }));
try { db.transaction((tx) => { tx.insert(users).values({ name: "Di", email: "di@example.com" }).run(); tx.rollback(); }); } catch (e) { log("rollback", e.constructor.name); }
log("delete", db.delete(posts).where(eq(posts.authorId, 2)).returning({ title: posts.title }).all());
log("users", db.select({ name: users.name }).from(users).orderBy(users.id).all().map((u) => u.name));
client.close();

// ---- prisma's client on @prisma/adapter-better-sqlite3 ----
const setup = new Database("prisma.db");
setup.exec(fs.readFileSync("prisma/init.sql", "utf8"));
setup.close();
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: "file:./prisma.db" }) });
log("create", await prisma.user.create({ data: { email: "a@example.com", name: "A", posts: { create: [{ title: "Hello" }, { title: "World", published: true }] } }, include: { posts: { orderBy: { id: "asc" } } } }));
log("createMany", await prisma.user.createMany({ data: [{ email: "b@example.com" }, { email: "c@example.com", name: "C" }] }));
log("findMany", await prisma.user.findMany({ where: { email: { endsWith: "@example.com" } }, include: { _count: { select: { posts: true } } }, orderBy: { id: "asc" } }));
log("findUnique", await prisma.user.findUnique({ where: { email: "c@example.com" }, select: { name: true } }));
log("update", await prisma.post.update({ where: { id: 1 }, data: { published: true, title: { set: "Hello!" } } }));
log("upsert", await prisma.user.upsert({ where: { email: "b@example.com" }, create: { email: "b@example.com" }, update: { name: "B" } }));
log("count", await prisma.post.count({ where: { published: true } }));
log("aggregate", await prisma.post.aggregate({ _count: { _all: true }, _max: { id: true }, _avg: { authorId: true } }));
log("groupBy", await prisma.post.groupBy({ by: ["published"], _count: { _all: true }, orderBy: { published: "asc" } }));
try { await prisma.user.create({ data: { email: "a@example.com" } }); } catch (e) { log("unique", [e.constructor.name, e.code, e.meta?.modelName ?? null, e.meta?.driverAdapterError?.cause?.originalCode ?? null]); }
try { await prisma.post.create({ data: { title: "Orphan", authorId: 99 } }); } catch (e) { log("foreign key", [e.constructor.name, e.code ?? null]); }
log("batch", await prisma.$transaction([prisma.user.count(), prisma.post.deleteMany({ where: { published: false } })]));
log("interactive", await prisma.$transaction(async (tx) => { const u = await tx.user.update({ where: { email: "c@example.com" }, data: { name: "Cee" } }); return tx.post.create({ data: { title: "By " + u.name, authorId: u.id } }); }));
try { await prisma.$transaction(async (tx) => { await tx.user.create({ data: { email: "d@example.com" } }); throw new Error("abort"); }); } catch (e) { log("rolled back", e.message); }
log("raw", await prisma.$queryRaw`SELECT email, name FROM "User" ORDER BY id`);
log("executeRaw", await prisma.$executeRaw`UPDATE "User" SET name = ${"Zed"} WHERE email = ${"b@example.com"}`);
log("final", await prisma.user.findMany({ select: { email: true, name: true, posts: { select: { title: true, published: true }, orderBy: { id: "asc" } } }, orderBy: { id: "asc" } }));
await prisma.$disconnect();
console.log(out.join("\n"));
for (const f of ["drizzle.db", "prisma.db"]) fs.rmSync(f, { force: true });
