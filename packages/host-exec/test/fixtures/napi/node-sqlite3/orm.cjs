// knex 3 and sequelize 6 on sqlite3: schema, inserts, transactions (a rollback), unique errors, joins.
const fs = require("fs");
(async () => {
  for (const f of ["k.db", "s.db"]) try { fs.unlinkSync(f); } catch {}
  const knex = require("knex")({ client: "sqlite3", connection: { filename: "k.db" }, useNullAsDefault: true });
  await knex.schema.createTable("users", (t) => { t.increments("id"); t.string("name").unique(); t.integer("age"); t.timestamps(true, true); });
  await knex("users").insert([{ name: "a", age: 1 }, { name: "b", age: 2 }]);
  await knex.transaction(async (trx) => { await trx("users").insert({ name: "c", age: 3 }); await trx("users").where({ name: "a" }).update({ age: 10 }); });
  try { await knex.transaction(async (trx) => { await trx("users").insert({ name: "d" }); throw new Error("rollback"); }); } catch (e) { console.log("rolled back", e.message); }
  try { await knex("users").insert({ name: "a" }); } catch (e) { console.log("unique", e.code, e.errno); }
  console.log("knex", JSON.stringify(await knex("users").select("id", "name", "age").orderBy("id")), JSON.stringify(await knex("users").count("* as n")));
  await knex.destroy();
  const { Sequelize, DataTypes, Op } = require("sequelize");
  const sq = new Sequelize({ dialect: "sqlite", storage: "s.db", logging: false });
  const Post = sq.define("Post", { title: { type: DataTypes.STRING, unique: true }, views: DataTypes.INTEGER, meta: DataTypes.JSON });
  const Tag = sq.define("Tag", { name: DataTypes.STRING });
  Post.hasMany(Tag);
  await sq.sync({ force: true });
  const p = await Post.create({ title: "hello", views: 3, meta: { a: [1, 2] } });
  await Tag.bulkCreate([{ name: "x", PostId: p.id }, { name: "y", PostId: p.id }]);
  await sq.transaction(async (t) => { await Post.increment("views", { by: 2, where: { id: p.id }, transaction: t }); });
  const got = await Post.findAll({ where: { views: { [Op.gt]: 1 } }, include: Tag, order: [[Tag, "name", "ASC"]] });
  console.log("sequelize", JSON.stringify(got.map((g) => [g.title, g.views, g.meta, g.Tags.map((t) => t.name)])));
  // Its dates, which it stores as "2020-02-02 00:00:00.000 +00:00" (V8's legacy form;: NaN on WebKit).
  console.log("sequelize dates", got.map((g) => [g.createdAt instanceof Date, Number.isNaN(g.createdAt.getTime()), g.updatedAt >= g.createdAt].join(" ")).join(","));
  try { await Post.create({ title: "hello" }); } catch (e) { console.log("seq unique", e.name); }
  console.log("raw", JSON.stringify(await sq.query("SELECT count(*) AS n FROM Tags", { type: "SELECT" })));
  await sq.close();
})().catch((e) => { console.error(e); process.exit(1); });
