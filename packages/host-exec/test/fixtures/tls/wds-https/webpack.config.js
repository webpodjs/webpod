module.exports = { mode: "development", entry: "./src/index.js", devtool: false, devServer: { server: "https", port: Number(process.env.PORT), hot: true, client: { logging: "none" } } };
