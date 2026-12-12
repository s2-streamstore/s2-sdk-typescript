export default {
	logLevel: "warn",
	build: {
		outDir: "out",
		emptyOutDir: false,
		lib: { entry: "entry.mjs", formats: ["es"], fileName: () => "bundle.js" },
	},
};
