const path = require("node:path");

module.exports = {
	mode: "production",
	entry: "./entry.mjs",
	output: { path: path.resolve(__dirname, "out"), filename: "bundle.js" },
	stats: "errors-warnings",
};
